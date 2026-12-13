// T9 — 세션 실행기. state/sessions/<sessionKey>/ 에 prompt.md·settings.json·env.bat·args.txt 생성,
// wt.exe로 새 Windows Terminal 창 띄움. F-4/F-5 교훈 적용: 명시적 헤더, acceptEdits로 전역 plan mode 덮어쓰기.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn as childSpawn } from "node:child_process";
import type { AismConfig } from "./config.js";
import { MANAGED_ENV } from "./config.js";
import type { Store } from "./store.js";
import type { Role } from "./machine.js";

export type SpawnFn = (
  cmd: string,
  args: string[],
  opts: { detached: boolean; stdio: "ignore" },
) => void;

export interface LaunchOptions {
  config: AismConfig;
  project: string;
  role: Role;
  folder: string | null;
  aismRoot: string;
  store?: Store;
  task: string | null; // 그 세션을 띄운 작업 ID (없으면 null — SessionInfo.task에 기록)
  spawn?: SpawnFn;
  now?: Date;
  hex?: string; // 4자리 hex, 기본 랜덤
  resumeSessionId?: string; // 있으면 --resume <id> + "AISM resume: <folder>" (S-9)
  firstInstruction?: string; // 있으면 AISM context 헤더에 "First instruction: …" (M2 polish §3 B)
  endpoint?: string; // 있으면 그 엔드포인트 묶음, 없으면(또는 설정에 없으면) 역할 설정 기본값
}

const toSlash = (p: string): string => p.replace(/\\/g, "/");
const toWin = (p: string): string => p.replace(/\//g, "\\");

function makeSessionKey(role: Role, now: Date, hex: string): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${role}-${ts}-${hex}`;
}

// 역할 권한 파일 경로 — Claude Code settings 형식 그대로 (ADR 0029). 없으면 빈 설정.
export function roleSettingsPath(aismRoot: string, role: Role): string {
  return path.join(aismRoot, "roles", "settings", `${role}.json`);
}

const isPlainObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// 세션 settings.json 생성 — 역할 파일을 바탕으로 보호 경로 deny와 AISM Stop 훅을 덧붙인다.
// 역할 파일의 deny·hooks는 유지하고 뒤에 추가만 한다 (사용자 규칙을 덮어쓰지 않음).
export function buildRoleSettings(args: {
  aismRoot: string;
  role: Role;
  protectedPaths: string[];
  hookTimeoutSec: number;
}): Record<string, unknown> {
  const file = roleSettingsPath(args.aismRoot, args.role);
  let base: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      throw new Error(`역할 권한 파일 JSON 파싱 실패: ${file} (${(e as Error).message})`);
    }
    if (!isPlainObj(parsed)) throw new Error(`역할 권한 파일은 객체여야 함: ${file}`);
    base = parsed;
  }
  const settings: Record<string, unknown> = { ...base };

  // permissions.deny += Edit(<보호 경로>)
  if (args.protectedPaths.length > 0) {
    const perms = isPlainObj(base.permissions) ? { ...base.permissions } : {};
    const deny = Array.isArray(perms.deny) ? [...(perms.deny as unknown[])] : [];
    for (const p of args.protectedPaths) {
      const rule = `Edit(${p})`;
      if (!deny.includes(rule)) deny.push(rule);
    }
    perms.deny = deny;
    settings.permissions = perms;
  }

  // hooks.Stop += AISM Stop 훅
  const hooks = isPlainObj(base.hooks) ? { ...base.hooks } : {};
  const stop = Array.isArray(hooks.Stop) ? [...(hooks.Stop as unknown[])] : [];
  stop.push({
    hooks: [
      {
        type: "command",
        command: "node",
        args: [`${toSlash(args.aismRoot)}/hooks/stop.js`],
        timeout: args.hookTimeoutSec,
      },
    ],
  });
  hooks.Stop = stop;
  settings.hooks = hooks;
  return settings;
}

export function launchSession(opts: LaunchOptions): { sessionKey: string; dir: string } {
  const { config, project, role, folder, aismRoot } = opts;
  const now = opts.now ?? new Date();
  const hex = opts.hex ?? crypto.randomBytes(2).toString("hex");

  const projectCfg = config.projects[project];
  if (!projectCfg) throw new Error(`unknown project: ${project}`);
  const roleCfg = config.roles[role];
  // 엔드포인트 지정 — 있으면 그 묶음, 설정에 없는 이름이면 역할 설정 기본값 (방어).
  const endpoint =
    opts.endpoint !== undefined && opts.endpoint in config.endpoints
      ? config.endpoints[opts.endpoint]
      : config.endpoints[roleCfg.endpoint];

  const sessionKey = makeSessionKey(role, now, hex);
  const dir = path.join(aismRoot, "state", "sessions", sessionKey);
  fs.mkdirSync(dir, { recursive: true });

  // prompt.md = 역할 프롬프트 파일들(설정 순서, aismRoot 기준 경로) + (있으면) roleOverlay + 생성 헤더.
  const promptParts: string[] = [];
  for (const name of roleCfg.prompt) {
    const p = path.join(aismRoot, name);
    promptParts.push(fs.readFileSync(p, "utf8").trim());
  }
  if (projectCfg.roleOverlay) {
    const overlayPath = path.join(projectCfg.root, projectCfg.roleOverlay);
    if (fs.existsSync(overlayPath)) {
      promptParts.push(fs.readFileSync(overlayPath, "utf8").trim());
    }
  }
  const header = [
    "## AISM context",
    `Project root: ${toSlash(projectCfg.root)}`,
    `Plans root: ${toSlash(path.join(projectCfg.root, projectCfg.plansDir))}`,
    `Task folder: ${folder ?? "(new task — wait for the user)"}`,
    ...(opts.firstInstruction ? [`First instruction: ${opts.firstInstruction}`] : []),
  ].join("\n");
  promptParts.push(header);
  fs.writeFileSync(path.join(dir, "prompt.md"), promptParts.join("\n\n") + "\n");

  // settings.json — 역할 권한 파일(roles/settings/<role>.json) + 보호 경로 deny + AISM Stop 훅 (ADR 0029).
  // 권한 모드만 args의 --permission-mode로 전달 (ADR 0010). 경로는 /로.
  const settings = buildRoleSettings({
    aismRoot,
    role,
    protectedPaths: role !== "coder" ? projectCfg.protectedPaths : [], // 보호 경로 — CODER에는 적용하지 않는다 (M2 §3 A).
    hookTimeoutSec: config.hookTimeoutSec,
  });
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(settings, null, 2) + "\n");

  // env.bat (CRLF) — 관리 변수 비움 → 역할 엔드포인트 묶음 → 역할 값(autoCompactWindow·effort) → AISM_PORT·AISM_SESSION_KEY → cd /d.
  const envLines = ["@echo off"];
  for (const v of MANAGED_ENV) envLines.push(`set "${v}="`);
  for (const [k, val] of Object.entries(endpoint)) envLines.push(`set "${k}=${val}"`);
  if (roleCfg.autoCompactWindow !== undefined) envLines.push(`set "CLAUDE_CODE_AUTO_COMPACT_WINDOW=${roleCfg.autoCompactWindow}"`);
  if (roleCfg.effort !== undefined) envLines.push(`set "CLAUDE_CODE_EFFORT_LEVEL=${roleCfg.effort}"`);
  envLines.push(`set "AISM_PORT=${config.port}"`);
  envLines.push(`set "AISM_SESSION_KEY=${sessionKey}"`);
  envLines.push(`cd /d "${projectCfg.root}"`);
  fs.writeFileSync(path.join(dir, "env.bat"), envLines.join("\r\n") + "\r\n");

  // args.txt (한 줄, ASCII) — prompt·settings·permission-mode·name·(folder 있으면) 초기 프롬프트.
  const argsParts: string[] = [];
  argsParts.push(`--append-system-prompt-file "${toWin(path.join(dir, "prompt.md"))}"`);
  argsParts.push(`--settings "${toWin(path.join(dir, "settings.json"))}"`);
  argsParts.push(`--permission-mode ${roleCfg.permissionMode ?? "acceptEdits"}`);
  argsParts.push(`--name "AISM ${role.toUpperCase()} ${folder ?? "new"}"`);
  if (opts.resumeSessionId) {
    argsParts.push(`--resume ${opts.resumeSessionId}`);
    argsParts.push(`"AISM resume: ${folder}"`);
  } else if (folder) {
    argsParts.push(`"AISM task: ${folder}"`);
  }
  fs.writeFileSync(path.join(dir, "args.txt"), argsParts.join(" ") + "\n");

  // 실행 — wt.exe -w new --title "AISM · <project>/<folder|new> · <ROLE>" cmd /k <bat> <dir>.
  const title = `AISM · ${project}/${folder ?? "new"} · ${role.toUpperCase()}`;
  const batPath = path.join(aismRoot, "scripts", "launch_session.bat");
  const wtArgs = ["-w", "new", "--title", title, "cmd", "/k", batPath, dir];
  const spawnOpts = { detached: true, stdio: "ignore" as const };
  if (opts.spawn) opts.spawn("wt.exe", wtArgs, spawnOpts);
  else childSpawn("wt.exe", wtArgs, spawnOpts).unref();

  // Store에 세션 등록.
  if (opts.store) {
    opts.store.state.sessions[sessionKey] = {
      role,
      project,
      folder,
      launchedAt: now.getTime(),
      sessionIds: [],
      activeSessionId: null,
      switchedOnce: false,
      task: opts.task,
      hookTimeoutSec: config.hookTimeoutSec, // settings.json에 쓴 값과 동일 — 파킹 타이머 상한 (G2).
    };
    opts.store.save();
  }

  return { sessionKey, dir };
}
