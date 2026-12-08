// T12 완료 조건 — (추가) PLANNER idle일 때 VERIFIER Stop(REVISE) → undelivered·notify·pendingAction.deliver → PLANNER Stop 시 삭제.
// 그리고 launcher·파일 읽기 주입 시나리오: 새 작업 → … → PASS.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import type { AismConfig } from "./config.js";
import { AISM_ROOT, loadConfig } from "./config.js";
import { Store, type Task } from "./store.js";
import { Sessions } from "./sessions.js";
import { Orchestrator, splitHandoff } from "./orchestrator.js";
import {
  instructionApproveAndTodo,
  instructionPlanRevise,
  instructionVerifyPlan,
  instructionReviewTodo,
  instructionTodoRevise,
  instructionChecklist,
  instructionCommitPlan,
  instructionImplement,
  instructionVerdictLine,
  type Reply,
  type Action,
} from "./machine.js";
import { shouldToast } from "./toast.js";
import type { LaunchOptions } from "./launcher.js";

type Timer = ReturnType<typeof setTimeout>;

function setup(opts: {
  gitInfo?: (root: string) => { branch: string | null } | null;
  configPath?: string;
  updateConfig?: (p: string, mutate: (d: Record<string, unknown>) => void) => boolean;
  endpoints?: Record<string, Record<string, string>>;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aism-orch-"));
  const plansDir = path.join(root, ".claude/plans");
  const folder = "261111-alpha";
  fs.mkdirSync(plansDir, { recursive: true });

  const config: AismConfig = {
    port: 4400,
    endpoints: opts.endpoints ?? { cloud: {}, local: {} },
    roles: {
      planner: { endpoint: "cloud", prompt: [] },
      verifier: { endpoint: "local", prompt: [] },
      coder: { endpoint: "local", prompt: [] },
    },
    projects: { EWE: { root, plansDir: ".claude/plans", protectedPaths: [] } },
    confirmFromVersion: 5,
    maxConsecutiveBlocks: 3,
    parkLimitSec: 3300,
    hookTimeoutSec: 3600,
  };

  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aism-orch-store-"));
  const store = new Store(storeDir);
  let timerFn: (() => void) | null = null;
  const setTimer = (fn: () => void, _ms: number): Timer => {
    timerFn = fn;
    return {} as Timer;
  };
  const clearTimer = (_t: Timer): void => {
    timerFn = null;
  };
  const sessions = new Sessions(store, 3300, { setTimer, clearTimer });

  const launchCalls: LaunchOptions[] = [];
  let keyCounter = 0;
  const fakeLaunch = (opts: LaunchOptions) => {
    launchCalls.push(opts);
    const sessionKey = `${opts.role}-fake-${++keyCounter}`;
    if (opts.store) {
      opts.store.state.sessions[sessionKey] = {
        role: opts.role,
        project: opts.project,
        folder: opts.folder,
        launchedAt: Date.now() - 60000, // 과거 — findNewPlanV1이 새로 만든 plan-v1.md를 찾도록.
        sessionIds: [],
        activeSessionId: null,
        switchedOnce: false,
        task: opts.task,
      };
    }
    return { sessionKey, dir: "/fake" };
  };

  const toasts: string[] = [];
  let gitInfoImpl: (root: string) => { branch: string | null } | null = opts.gitInfo ?? (() => null);
  const orchestrator = new Orchestrator({
    config,
    store,
    sessions,
    launch: fakeLaunch,
    aismRoot: root,
    toast: (_t, m) => toasts.push(m),
    gitInfo: (r) => gitInfoImpl(r),
    ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}),
    ...(opts.updateConfig !== undefined ? { updateConfig: opts.updateConfig } : {}),
  });

  return {
    root,
    plansDir,
    folder,
    taskDir: path.join(plansDir, folder),
    config,
    store,
    sessions,
    orchestrator,
    launchCalls,
    toasts,
    setGitInfo: (fn: (root: string) => { branch: string | null } | null) => {
      gitInfoImpl = fn;
    },
    cleanup: () => {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(storeDir, { recursive: true, force: true });
    },
  };
}

// T3 — 작업 시드 도우미. ID t-test-<n>, tasks에 넣고 반환.
let taskSeq = 0;
function seedTask(store: Store, partial?: Partial<Task>): Task {
  const id = `t-test-${++taskSeq}`;
  const task: Task = {
    id,
    project: "EWE",
    folder: null,
    startedAt: Date.now(),
    assigned: { planner: null, verifier: null, coder: null },
    record: { notified: [], consecutiveBlocks: {}, instructed: [] },
    undelivered: [],
    commitDoneT: null,
    ...partial,
  };
  store.state.tasks[id] = task;
  return task;
}

// 세션 정보 등록 도우미.
function addSession(store: Store, key: string, role: "planner" | "verifier" | "coder", task: Task, folder: string | null) {
  store.state.sessions[key] = {
    role,
    project: "EWE",
    folder,
    launchedAt: 0,
    sessionIds: [],
    activeSessionId: null,
    switchedOnce: false,
    task: task.id,
  };
}

// private 접근 — 로컬 대기열 내부 상태 확인용.
const internal = (o: Orchestrator) =>
  o as unknown as {
    localBusy: Record<string, string>;
    localQueue: Record<string, Array<{ taskId: string; kind: "block" | "launch"; role: string; sessionKey?: string; text: string }>>;
    launchRole(task: Task, role: "planner" | "verifier" | "coder", instruction?: string): string;
  };

describe("undeliverable (C2-1)", () => {
  it("PLANNER idle일 때 VERIFIER Stop(REVISE) → undelivered·notify·pendingAction.deliver → PLANNER Stop 시 삭제", () => {
    const env = setup();
    const { orchestrator, store, sessions, taskDir, folder } = env;

    // task + PLANNER(idle)·VERIFIER(working) 세션 설정 (W4 배정).
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: task.id,
    };
    store.state.sessions["verifier-1"] = {
      role: "verifier",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["v1"],
      activeSessionId: "v1",
      switchedOnce: false,
      task: task.id,
    };
    sessions.register("planner-1", "idle");
    sessions.register("verifier-1", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");
    fs.writeFileSync(path.join(taskDir, "plan-v1-verify.md"), "# verify\n\n판정: REVISE\n");

    // VERIFIER Stop → 행 6 → PLANNER(idle)에 undeliverable.
    let replyV: Reply | null = null;
    orchestrator.handleStop("verifier-1", { session_id:"v1" }, (r) => (replyV = r), () => {});
    expect(sessions.stateOf("verifier-1")).toBe("parked"); // VERIFIER hold
    expect(task.undelivered).toHaveLength(1);
    expect(task.undelivered[0].role).toBe("planner");
    expect(task.undelivered[0].text).toBe(instructionPlanRevise(1));
    expect(orchestrator.pendingAction(task)).toEqual({ kind: "deliver", role: "planner", text: instructionPlanRevise(1) });
    const notifyEvents = store.readTaskEvents(task.id).filter((e) => e.type === "notify");
    expect(notifyEvents).toHaveLength(1);
    expect(notifyEvents[0].key).toBe("undeliverable-planner");

    // PLANNER Stop → undelivered 삭제 + 행 4 (IN_REVIEW·verify 있음) → allow.
    let replyP: Reply | null = null;
    orchestrator.handleStop("planner-1", { session_id:"p1" }, (r) => (replyP = r), () => {});
    expect(task.undelivered).toHaveLength(0);
    expect(replyP).toEqual({ action: "allow" });
    expect(sessions.stateOf("planner-1")).toBe("idle");

    env.cleanup();
  });

  it("PLANNER detached일 때 VERIFIER Stop(REVISE) → 새 세션 없음·배정 유지·undelivered·notify → PLANNER Stop 시 삭제", () => {
    const env = setup();
    const { orchestrator, store, sessions, taskDir, folder } = env;

    // 첫 테스트와 같은 준비 — 단 PLANNER는 detached.
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: task.id,
    };
    store.state.sessions["verifier-1"] = {
      role: "verifier",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["v1"],
      activeSessionId: "v1",
      switchedOnce: false,
      task: task.id,
    };
    sessions.register("planner-1", "detached");
    sessions.register("verifier-1", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");
    fs.writeFileSync(path.join(taskDir, "plan-v1-verify.md"), "# verify\n\n판정: REVISE\n");

    // VERIFIER Stop → 행 6 → PLANNER(detached)에 undeliverable — 새 세션 없음.
    let replyV: Reply | null = null;
    orchestrator.handleStop("verifier-1", { session_id:"v1" }, (r) => (replyV = r), () => {});
    expect(env.launchCalls.length).toBe(0);
    expect(task.assigned.planner).toBe("planner-1");
    expect(task.undelivered).toHaveLength(1);
    expect(task.undelivered[0].role).toBe("planner");
    expect(task.undelivered[0].text).toBe(instructionPlanRevise(1));
    const notifyEvents = store.readTaskEvents(task.id).filter((e) => e.type === "notify");
    expect(notifyEvents).toHaveLength(1);
    expect(notifyEvents[0].key).toBe("undeliverable-planner");

    // PLANNER Stop → undelivered 삭제 + 행 4 (IN_REVIEW·verify 있음) → allow.
    let replyP: Reply | null = null;
    orchestrator.handleStop("planner-1", { session_id:"p1" }, (r) => (replyP = r), () => {});
    expect(task.undelivered).toHaveLength(0);
    expect(replyP).toEqual({ action: "allow" });

    env.cleanup();
  });
});

describe("A — Stop 처리 밖 상태 변경 브로드캐스트", () => {
  it("close → detached 시 onChange → hub에 state 브로드캐스트 1회 (assignedDisplay.planner disconnected)", () => {
    const env = setup();
    const { orchestrator, store, sessions, folder } = env;

    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: task.id,
    };

    let closeCb: (() => void) | null = null;
    sessions.onStop("planner-1", "p1", () => {}, (cb) => (closeCb = cb));

    // T5 — state는 그 작업 채널에만. 클라이언트를 작업 채널에 부착.
    const writes: string[] = [];
    orchestrator.getHub().add({ write: (raw) => writes.push(raw), close: () => {} }, task.id);

    closeCb!();
    expect(writes).toHaveLength(1);
    expect(writes[0].startsWith("event: state\n")).toBe(true);
    const state = JSON.parse(writes[0].split("data: ")[1]);
    expect(state.assignedDisplay.planner).toBe("disconnected");

    env.cleanup();
  });
});

describe("CODER 배정 게이트", () => {
  it("CODER 배정 세션의 Stop은 배정 게이트를 통과한다", () => {
    const env = setup();
    const { orchestrator, store, sessions, taskDir, folder } = env;

    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: "coder-1" },
    });
    store.state.sessions["coder-1"] = {
      role: "coder",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["c1"],
      activeSessionId: "c1",
      switchedOnce: false,
      task: task.id,
    };
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_PROGRESS\n");

    let reply: Reply | null = null;
    orchestrator.handleStop("coder-1", { session_id: "c1" }, (r) => (reply = r), () => {});

    // stop·reply는 그 세션 작업 파일에 (T4). stop 다음에 reply.
    const taskEvents = store.readTaskEvents(task.id);
    const stopIdx = taskEvents.findIndex((e) => e.type === "stop" && e.sessionKey === "coder-1");
    const replyIdx = taskEvents.findIndex((e) => e.type === "reply" && e.sessionKey === "coder-1");
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(replyIdx).toBeGreaterThan(stopIdx);
    expect(sessions.stateOf("coder-1")).toBe("idle");

    // c7 — IN_PROGRESS Stop → coder-stopped 알림 (todo 없음 → T null). notify는 그 작업 파일 (T5).
    expect(store.readTaskEvents(task.id).some((e) => e.type === "notify" && e.key === "coder-stopped-vnull")).toBe(true);

    env.cleanup();
  });
});

describe("시나리오 (launcher·파일 주입)", () => {
  it("새 작업 → PLANNER Stop allow → bind+hold+VERIFIER launch → REVISE block → … → PASS: VERIFIER hold(파킹) + notify + PLANNER block(todo 지시)", () => {
    const env = setup();
    const { orchestrator, store, sessions, plansDir, folder, taskDir } = env;

    // Step 0 — 새 작업.
    const r0 = orchestrator.newTask("EWE");
    expect(r0.ok).toBe(true);
    orchestrator.relaunch(r0.taskId!, "planner", "new");
    const task = store.state.tasks[r0.taskId!]!;
    expect(task.project).toBe("EWE");
    expect(task.folder).toBeNull();
    const planKey = Object.keys(store.state.sessions).find((k) => store.state.sessions[k].role === "planner")!;
    expect(sessions.stateOf(planKey)).toBe("unbound");

    // Step 1 — PLANNER Stop (folder 없음) → allow.
    let reply1: Reply | null = null;
    orchestrator.handleStop(planKey, { session_id:"s1" }, (r) => (reply1 = r), () => {});
    expect(reply1).toEqual({ action: "allow" });
    expect(sessions.stateOf(planKey)).toBe("idle");

    // Step 2 — PLANNER가 plan-v1.md 생성 후 Stop → bind + hold + VERIFIER launch 한 번에 (W1).
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");
    let reply2: Reply | null = null;
    orchestrator.handleStop(planKey, { session_id:"s1" }, (r) => (reply2 = r), () => {});
    expect(task.folder).toBe(folder);
    expect(store.state.sessions[planKey].folder).toBe(folder);
    expect(sessions.stateOf(planKey)).toBe("parked"); // hold — reply 아직 방출 안 됨
    const verifyKey = Object.keys(store.state.sessions).find((k) => store.state.sessions[k].role === "verifier")!;
    expect(verifyKey).toBeDefined();
    expect(sessions.stateOf(verifyKey)).toBe("working");

    // Step 3 — PLANNER가 다시 Stop → 이전 pending을 allow로 방출 + 재 hold (VERIFIER working).
    let reply3: Reply | null = null;
    orchestrator.handleStop(planKey, { session_id:"s1" }, (r) => (reply3 = r), () => {});
    expect(reply2).toEqual({ action: "allow" }); // Step 2의 pending 방출
    expect(sessions.stateOf(planKey)).toBe("parked");

    // Step 4 — VERIFIER가 plan-v1-verify.md(REVISE) 생성 후 Stop → PLANNER block + VERIFIER hold.
    fs.writeFileSync(path.join(taskDir, "plan-v1-verify.md"), "# verify\n\n판정: REVISE\n");
    let reply4: Reply | null = null;
    orchestrator.handleStop(verifyKey, { session_id:"v1" }, (r) => (reply4 = r), () => {});
    expect(sessions.stateOf(verifyKey)).toBe("parked"); // VERIFIER hold
    expect(reply3).toEqual({ action: "block", reason: instructionPlanRevise(1) }); // PLANNER block
    expect(sessions.stateOf(planKey)).toBe("working");

    // Step 5 — PLANNER가 plan-v2.md 생성 후 Stop → hold + VERIFIER block.
    fs.writeFileSync(path.join(taskDir, "plan-v2.md"), "Status: IN_REVIEW\n");
    let reply5: Reply | null = null;
    orchestrator.handleStop(planKey, { session_id:"s1" }, (r) => (reply5 = r), () => {});
    expect(sessions.stateOf(planKey)).toBe("parked");
    expect(reply4).toEqual({ action: "block", reason: instructionVerifyPlan(2) }); // VERIFIER block
    expect(sessions.stateOf(verifyKey)).toBe("working");

    // Step 6 — VERIFIER가 plan-v2-verify.md(PASS) 생성 후 Stop → VERIFIER hold(파킹, plan-v5 P6) + notify + PLANNER block(todo 지시, W5).
    fs.writeFileSync(path.join(taskDir, "plan-v2-verify.md"), "# verify\n\n판정: PASS\n");
    let reply6: Reply | null = null;
    orchestrator.handleStop(verifyKey, { session_id:"v1" }, (r) => (reply6 = r), () => {});
    expect(reply6).toBeNull(); // VERIFIER hold — reply 방출 안 됨 (plan-v5 P6)
    expect(reply5).toEqual({ action: "block", reason: instructionApproveAndTodo(2) }); // PLANNER block (W5)
    expect(sessions.stateOf(planKey)).toBe("working");
    expect(sessions.stateOf(verifyKey)).toBe("parked"); // VERIFIER 파킹 대기 (plan-v5 P6)
    const passNotify = store.readTaskEvents(task.id).find((e) => e.type === "notify" && e.key === "pass-v2");
    expect(passNotify).toBeDefined();

    env.cleanup();
  });
});

// T10 — W1·W4·W5·W6 시나리오 (plan-v8).
describe("T10 시나리오 (W1·W4·W5·W6)", () => {
  it("W1 — 새 작업 → plan-v1(IN_REVIEW) → PLANNER Stop 한 번: bind 이벤트 + VERIFIER launch + PLANNER hold", () => {
    const env = setup();
    const { orchestrator, store, sessions, plansDir } = env;

    const r0 = orchestrator.newTask("EWE");
    expect(r0.ok).toBe(true);
    orchestrator.relaunch(r0.taskId!, "planner", "new");
    const task = store.state.tasks[r0.taskId!]!;
    const planKey = task.assigned.planner!;
    expect(sessions.stateOf(planKey)).toBe("unbound");

    // PLANNER가 plan-v1.md(IN_REVIEW)를 만든 뒤 Stop.
    const w1Folder = "261111-w1";
    fs.mkdirSync(path.join(plansDir, w1Folder), { recursive: true });
    fs.writeFileSync(path.join(plansDir, w1Folder, "plan-v1.md"), "Status: IN_REVIEW\n");

    let reply: Reply | null = null;
    orchestrator.handleStop(planKey, { session_id: "s1" }, (r) => (reply = r), () => {});

    // bind — folder 바인딩 + bind 이벤트 (작업 파일, T4).
    expect(task.folder).toBe(w1Folder);
    expect(store.readTaskEvents(task.id).some((e) => e.type === "bind" && e.folder === w1Folder)).toBe(true);
    // VERIFIER launch + 배정.
    const verifyKey = task.assigned.verifier;
    expect(verifyKey).not.toBeNull();
    expect(sessions.stateOf(verifyKey!)).toBe("working");
    // PLANNER hold — reply 아직 방출 안 됨.
    expect(sessions.stateOf(planKey)).toBe("parked");
    expect(reply).toBeNull();

    env.cleanup();
  });

  it("W1 게이트 — 작업 A 종료 → 작업 B 시작 → A의 PLANNER key Stop: 즉시 allow, B folder null 유지", () => {
    const env = setup();
    const { orchestrator, store } = env;

    const rA = orchestrator.newTask("EWE");
    expect(rA.ok).toBe(true);
    orchestrator.relaunch(rA.taskId!, "planner", "new");
    const planKeyA = store.state.tasks[rA.taskId!]!.assigned.planner!;
    orchestrator.closeTask(rA.taskId!);

    const rB = orchestrator.newTask("EWE");
    expect(rB.ok).toBe(true);
    orchestrator.relaunch(rB.taskId!, "planner", "new");
    const taskB = store.state.tasks[rB.taskId!]!;
    expect(taskB.folder).toBeNull();
    expect(taskB.assigned.planner).not.toBe(planKeyA);

    // A의 PLANNER key로 Stop — B에 배정되지 않았으므로 즉시 allow, 평가 없음.
    let reply: Reply | null = null;
    orchestrator.handleStop(planKeyA, { session_id: "s1" }, (r) => (reply = r), () => {});
    expect(reply).toEqual({ action: "allow" });
    expect(taskB.folder).toBeNull();

    env.cleanup();
  });

  it("W4 — VERIFIER idle relaunch 허용·배정 교체·이전 키 Stop 즉시 allow, parked 409", () => {
    const env = setup();
    const { orchestrator, store, sessions, folder } = env;

    // bound 작업 + PLANNER(idle)·VERIFIER(idle).
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: task.id,
    };
    store.state.sessions["verifier-1"] = {
      role: "verifier",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["v1"],
      activeSessionId: "v1",
      switchedOnce: false,
      task: task.id,
    };
    sessions.register("planner-1", "idle");
    sessions.register("verifier-1", "idle");

    // VERIFIER idle relaunch → 허용 + assigned.verifier 교체.
    const r1 = orchestrator.relaunch(task.id, "verifier");
    expect(r1.ok).toBe(true);
    const newVerifyKey = task.assigned.verifier!;
    expect(newVerifyKey).not.toBe("verifier-1");
    expect(sessions.stateOf(newVerifyKey)).toBe("working");

    // 이전 키 Stop → 배정되지 않으므로 즉시 allow.
    let replyOld: Reply | null = null;
    orchestrator.handleStop("verifier-1", { session_id: "v1" }, (r) => (replyOld = r), () => {});
    expect(replyOld).toEqual({ action: "allow" });

    // VERIFIER parked relaunch → 409.
    sessions.register(newVerifyKey, "parked");
    const r2 = orchestrator.relaunch(task.id, "verifier");
    expect(r2.ok).toBe(false);
    expect(r2.status).toBe(409);

    env.cleanup();
  });

  it("W4 — folder null: PLANNER unbound relaunch 허용·VERIFIER 409, closeTask 시 pending allow 해제", () => {
    const env = setup();
    const { orchestrator, store, sessions } = env;

    // 새 작업 (folder null, PLANNER unbound).
    const r0 = orchestrator.newTask("EWE");
    expect(r0.ok).toBe(true);
    orchestrator.relaunch(r0.taskId!, "planner", "new");
    const task = store.state.tasks[r0.taskId!]!;
    const planKey = task.assigned.planner!;
    expect(sessions.stateOf(planKey)).toBe("unbound");

    // PLANNER unbound relaunch → 허용 (새 키 unbound).
    const r1 = orchestrator.relaunch(task.id, "planner");
    expect(r1.ok).toBe(true);
    const newPlanKey = task.assigned.planner!;
    expect(newPlanKey).not.toBe(planKey);
    expect(sessions.stateOf(newPlanKey)).toBe("unbound");

    // VERIFIER relaunch → 409 (folder is null).
    const r2 = orchestrator.relaunch(task.id, "verifier");
    expect(r2.ok).toBe(false);
    expect(r2.error).toBe("folder is null");

    // closeTask — 배정된 세션의 pending을 allow로 해제.
    store.state.sessions[newPlanKey] = {
      role: "planner",
      project: "EWE",
      folder: null,
      launchedAt: 0,
      sessionIds: ["p2"],
      activeSessionId: "p2",
      switchedOnce: false,
      task: task.id,
    };
    let replyP: Reply | null = null;
    sessions.onStop(newPlanKey, "p2", (r) => (replyP = r), () => {});
    expect(sessions.stateOf(newPlanKey)).toBe("parked");
    orchestrator.closeTask(task.id);
    expect(replyP).toEqual({ action: "allow" });
    expect(store.state.tasks[task.id]).toBeUndefined();

    env.cleanup();
  });

  it("T7 — resume relaunch: 허용(detached·activeSessionId) + 409(activeSessionId null·parked·CODER folder null) + resumable", () => {
    const env = setup();
    const { orchestrator, store, sessions, folder, launchCalls } = env;

    // bound 작업 + PLANNER(detached — 미등록) activeSessionId "p1".
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: task.id,
    };

    // resumable — activeSessionId 있음 → true.
    expect(orchestrator.getState(task.id).sessions["planner-1"].resumable).toBe(true);

    // resume 허용 → ok + launchCalls 마지막 resumeSessionId "p1" + 새 키 working + 이벤트 resume: true.
    const r1 = orchestrator.relaunch(task.id, "planner", "resume");
    expect(r1.ok).toBe(true);
    const newKey = task.assigned.planner!;
    expect(newKey).not.toBe("planner-1");
    expect(sessions.stateOf(newKey)).toBe("working");
    const lastLaunch = launchCalls[launchCalls.length - 1];
    expect(lastLaunch.resumeSessionId).toBe("p1");
    // launch 이벤트는 그 세션 작업 파일에 (T4).
    const events = store.readTaskEvents(task.id);
    const launchEv = events.filter((e) => e.type === "launch" && e.sessionKey === newKey);
    expect(launchEv[launchEv.length - 1].resume).toBe(true);

    // 409 — activeSessionId null (detached인데 session_id 없음) → cannot resume.
    task.assigned.planner = "planner-2";
    store.state.sessions["planner-2"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: [],
      activeSessionId: null,
      switchedOnce: false,
      task: task.id,
    };
    const r2 = orchestrator.relaunch(task.id, "planner", "resume");
    expect(r2.ok).toBe(false);
    expect(r2.error).toBe("cannot resume");

    // 409 — 상태 parked → 기존 "session is parked".
    task.assigned.planner = "planner-3";
    store.state.sessions["planner-3"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p3"],
      activeSessionId: "p3",
      switchedOnce: false,
      task: task.id,
    };
    sessions.register("planner-3", "parked");
    const r3 = orchestrator.relaunch(task.id, "planner", "resume");
    expect(r3.ok).toBe(false);
    expect(r3.error).toBe("session is parked");

    // 409 — CODER folder null.
    task.folder = null;
    task.assigned.coder = "coder-1";
    const r4 = orchestrator.relaunch(task.id, "coder", "resume");
    expect(r4.ok).toBe(false);
    expect(r4.error).toBe("folder is null");

    // resumable — activeSessionId null → false (planner-2 배정).
    task.assigned.planner = "planner-2";
    expect(orchestrator.getState(task.id).sessions["planner-2"].resumable).toBe(false);

    env.cleanup();
  });

  it("M2 polish — peer 없음 launch (PLANNER Stop IN_REVIEW, VERIFIER 미배정) → firstInstruction + 이벤트 instruction", () => {
    const env = setup();
    const { orchestrator, store, sessions, folder, taskDir, launchCalls } = env;

    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: task.id,
    };
    sessions.register("planner-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");

    orchestrator.handleStop("planner-1", { session_id: "p1" }, () => {}, () => {});

    const lastLaunch = launchCalls[launchCalls.length - 1];
    expect(lastLaunch.role).toBe("verifier");
    expect(lastLaunch.firstInstruction).toBe(instructionVerifyPlan(1));
    const newKey = task.assigned.verifier!;
    // launch 이벤트는 그 세션 작업 파일에 (T4).
    const launchEv = store.readTaskEvents(task.id).filter((e) => e.type === "launch" && e.sessionKey === newKey);
    expect(launchEv[launchEv.length - 1].instruction).toBe(instructionVerifyPlan(1));

    env.cleanup();
  });

  it("M2 polish — relaunch: undelivered 있으면 firstInstruction·이벤트 instruction·undelivered 삭제, 없으면 둘 다 없음", () => {
    const env = setup();
    const { orchestrator, store, sessions, folder, launchCalls } = env;

    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
      undelivered: [{ role: "planner", text: instructionPlanRevise(1) }],
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: task.id,
    };
    sessions.register("planner-1", "detached");

    // relaunch(새로) → undelivered를 firstInstruction으로 전달 + 삭제.
    const r1 = orchestrator.relaunch(task.id, "planner");
    expect(r1.ok).toBe(true);
    const newKey = task.assigned.planner!;
    expect(newKey).not.toBe("planner-1");
    const lastLaunch = launchCalls[launchCalls.length - 1];
    expect(lastLaunch.firstInstruction).toBe(instructionPlanRevise(1));
    expect(task.undelivered).toEqual([]);
    // launch 이벤트는 그 세션 작업 파일에 (T4).
    const launchEv = store.readTaskEvents(task.id).filter((e) => e.type === "launch" && e.sessionKey === newKey);
    expect(launchEv[launchEv.length - 1].instruction).toBe(instructionPlanRevise(1));

    // 다시 relaunch (undelivered 없음) → 둘 다 없음.
    const r2 = orchestrator.relaunch(task.id, "planner");
    expect(r2.ok).toBe(true);
    const newKey2 = task.assigned.planner!;
    const lastLaunch2 = launchCalls[launchCalls.length - 1];
    expect(lastLaunch2.firstInstruction).toBeUndefined();
    const launchEv2 = store.readTaskEvents(task.id).filter((e) => e.type === "launch" && e.sessionKey === newKey2);
    expect("instruction" in launchEv2[launchEv2.length - 1]).toBe(false);

    env.cleanup();
  });

  it("M2 polish — relaunch working 상태 (새로·이어서) → ok, parked → 409 session is parked", () => {
    const env = setup();
    const { orchestrator, store, sessions, folder } = env;

    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: task.id,
    };
    sessions.register("planner-1", "working");

    // working relaunch(새로) → ok.
    const r1 = orchestrator.relaunch(task.id, "planner");
    expect(r1.ok).toBe(true);
    const newKey = task.assigned.planner!;
    expect(newKey).not.toBe("planner-1");

    // working relaunch(이어서) → ok (activeSessionId 있음).
    store.state.sessions[newKey].activeSessionId = "p2";
    const r2 = orchestrator.relaunch(task.id, "planner", "resume");
    expect(r2.ok).toBe(true);

    // parked → 409.
    task.assigned.planner = "planner-3";
    store.state.sessions["planner-3"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p3"],
      activeSessionId: "p3",
      switchedOnce: false,
      task: task.id,
    };
    sessions.register("planner-3", "parked");
    const r3 = orchestrator.relaunch(task.id, "planner");
    expect(r3.ok).toBe(false);
    expect(r3.error).toBe("session is parked");

    env.cleanup();
  });

  it("W5 — PASS(PLANNER parked)→block+기록, PASS(PLANNER working)→무동작, PLANNER Stop block 1회→다음 allow, TODO_READY→allow+notify+pendingAction", () => {
    const env = setup();
    const { orchestrator, store, sessions, taskDir, folder } = env;

    // bound 작업 + PLANNER(idle)·VERIFIER(working).
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: task.id,
    };
    store.state.sessions["verifier-1"] = {
      role: "verifier",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["v1"],
      activeSessionId: "v1",
      switchedOnce: false,
      task: task.id,
    };
    sessions.register("planner-1", "idle");
    sessions.register("verifier-1", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");

    // PLANNER Stop (IN_REVIEW·verify 없음) → 행 3 hold (VERIFIER working → 지시 무동작).
    let replyP1: Reply | null = null;
    orchestrator.handleStop("planner-1", { session_id: "p1" }, (r) => (replyP1 = r), () => {});
    expect(sessions.stateOf("planner-1")).toBe("parked");

    // (a) VERIFIER가 PASS를 쓰고 Stop → 행 8: VERIFIER hold(파킹, plan-v5 P6) + notify pass-v1 + PLANNER block + 기록.
    fs.writeFileSync(path.join(taskDir, "plan-v1-verify.md"), "# verify\n\n판정: PASS\n");
    let replyV1: Reply | null = null;
    orchestrator.handleStop("verifier-1", { session_id: "v1" }, (r) => (replyV1 = r), () => {});
    expect(replyV1).toBeNull(); // VERIFIER hold — 방출 안 됨 (plan-v5 P6)
    expect(sessions.stateOf("verifier-1")).toBe("parked"); // 파킹 대기 (plan-v5 P6)
    expect(replyP1).toEqual({ action: "block", reason: instructionApproveAndTodo(1) });
    expect(sessions.stateOf("planner-1")).toBe("working");
    expect(task.record.instructed).toContain("todo-v1");
    expect(store.readTaskEvents(task.id).some((e) => e.type === "notify" && e.key === "pass-v1")).toBe(true);

    // (b) PLANNER working일 때 PASS → PLANNER에 대한 Action 없음. 재-Stop 시 이전 hold가 allow로 방출(replyV1), 새 Stop은 다시 hold.
    let replyV2: Reply | null = null;
    orchestrator.handleStop("verifier-1", { session_id: "v1" }, (r) => (replyV2 = r), () => {});
    expect(replyV1).toEqual({ action: "allow" }); // 이전 hold 방출 (plan-v5 P6)
    expect(replyV2).toBeNull(); // 새 Stop — 다시 hold (plan-v5 P6)
    expect(sessions.stateOf("planner-1")).toBe("working");

    // (c) 새 작업 — PLANNER Stop(IN_REVIEW+PASS, 미기록) → 행 4p block 1회 → 다음 Stop allow.
    const env2 = setup();
    const { store: store2, sessions: sessions2, taskDir: taskDir2, folder: folder2 } = env2;
    const task2 = seedTask(store2, {
      folder: folder2,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
    });
    store2.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder: folder2,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: task2.id,
    };
    store2.state.sessions["verifier-1"] = {
      role: "verifier",
      project: "EWE",
      folder: folder2,
      launchedAt: 0,
      sessionIds: ["v1"],
      activeSessionId: "v1",
      switchedOnce: false,
      task: task2.id,
    };
    sessions2.register("planner-1", "idle");
    sessions2.register("verifier-1", "working");
    fs.mkdirSync(taskDir2, { recursive: true });
    fs.writeFileSync(path.join(taskDir2, "plan-v1.md"), "Status: IN_REVIEW\n");
    fs.writeFileSync(path.join(taskDir2, "plan-v1-verify.md"), "# verify\n\n판정: PASS\n");

    let r1: Reply | null = null;
    env2.orchestrator.handleStop("planner-1", { session_id: "p1" }, (r) => (r1 = r), () => {});
    expect(r1).toEqual({ action: "block", reason: instructionApproveAndTodo(1) });
    expect(task2.record.instructed).toContain("todo-v1");

    let r2: Reply | null = null;
    env2.orchestrator.handleStop("planner-1", { session_id: "p1" }, (r) => (r2 = r), () => {});
    expect(r2).toEqual({ action: "allow" });

    // (d) PLANNER가 Status를 TODO_READY로 바꾸고 Stop → allow + notify notodo-v1 (todo 파일 없음) + pendingAction null.
    fs.writeFileSync(path.join(taskDir2, "plan-v1.md"), "Status: TODO_READY\n");
    let r3: Reply | null = null;
    env2.orchestrator.handleStop("planner-1", { session_id: "p1" }, (r) => (r3 = r), () => {});
    expect(r3).toEqual({ action: "allow" });
    expect(store2.readTaskEvents(task2.id).some((e) => e.type === "notify" && e.key === "notodo-v1")).toBe(true);
    expect(env2.orchestrator.pendingAction(task2)).toBeNull();

    env.cleanup();
    env2.cleanup();
  });

  it("M2 — todo 루프: TODO_READY → hold+launch(coder) → REVISE → PLANNER block → todo-v2 → CODER block → PASS·DONE → coder allow + done-v1 + PLANNER block(checklist 지시)", () => {
    const env = setup();
    const { orchestrator, store, sessions, taskDir, folder } = env;

    // bound 작업 + PLANNER(idle). CODER는 아직 배정 없음.
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: task.id,
    };
    sessions.register("planner-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: TODO_READY\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [ ] T1\n");

    // Step 1 — PLANNER Stop (TODO_READY, todo-v1 있음·verify 없음) → hold + launch(coder, folder 전달).
    let replyP1: Reply | null = null;
    orchestrator.handleStop("planner-1", { session_id: "p1" }, (r) => (replyP1 = r), () => {});
    expect(sessions.stateOf("planner-1")).toBe("parked"); // hold — reply 아직 방출 안 됨
    const coderKey = Object.keys(store.state.sessions).find((k) => store.state.sessions[k].role === "coder")!;
    expect(coderKey).toBeDefined();
    expect(store.state.sessions[coderKey].folder).toBe(folder);
    expect(sessions.stateOf(coderKey)).toBe("working");
    const lastLaunch = env.launchCalls[env.launchCalls.length - 1];
    expect(lastLaunch.role).toBe("coder");
    expect(lastLaunch.folder).toBe(folder);

    // Step 2 — CODER가 todo-v1-verify.md(REVISE) 쓰고 Stop → c3: hold(coder) + PLANNER에 block(instructionTodoRevise(1)).
    fs.writeFileSync(path.join(taskDir, "todo-v1-verify.md"), "# verify\n\n판정: REVISE\n");
    let replyC1: Reply | null = null;
    orchestrator.handleStop(coderKey, { session_id: "c1" }, (r) => (replyC1 = r), () => {});
    expect(sessions.stateOf(coderKey)).toBe("parked"); // hold
    expect(replyP1).toEqual({ action: "block", reason: instructionTodoRevise(1) });
    expect(sessions.stateOf("planner-1")).toBe("working");

    // Step 3 — PLANNER가 todo-v2.md 쓰고 Stop → 행 5t(b): hold + CODER에 block(instructionReviewTodo(2)).
    fs.writeFileSync(path.join(taskDir, "todo-v2.md"), "- [ ] T1\n");
    let replyP2: Reply | null = null;
    orchestrator.handleStop("planner-1", { session_id: "p1" }, (r) => (replyP2 = r), () => {});
    expect(sessions.stateOf("planner-1")).toBe("parked"); // hold
    expect(replyC1).toEqual({ action: "block", reason: instructionReviewTodo(2) });
    expect(sessions.stateOf(coderKey)).toBe("working");

    // Step 4 — CODER가 todo-v2-verify.md(PASS)·plan-v1 DONE 쓰고 Stop → c9: coder allow + done-v1 알림 + PLANNER block(instructionChecklist(1, 2)).
    fs.writeFileSync(path.join(taskDir, "todo-v2-verify.md"), "# verify\n\n판정: PASS\n");
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: DONE\n");
    let replyC2: Reply | null = null;
    orchestrator.handleStop(coderKey, { session_id: "c1" }, (r) => (replyC2 = r), () => {});
    expect(replyC2).toEqual({ action: "allow" });
    expect(sessions.stateOf(coderKey)).toBe("idle");
    expect(store.readTaskEvents(task.id).some((e) => e.type === "notify" && e.key === "done-v1")).toBe(true);
    expect(replyP2).toEqual({ action: "block", reason: instructionChecklist(1, 2) }); // c9 — 체크리스트 지시
    expect(sessions.stateOf("planner-1")).toBe("working");

    env.cleanup();
  });

  it("W6 — 작업 A 기록이 B로 이어지지 않음: pass-v1·todo 지시 다시 나옴, A의 undelivered는 B의 pendingAction에 없음", () => {
    const env = setup();
    const { orchestrator, store, sessions, taskDir, folder, plansDir } = env;

    // 작업 A — bound + PLANNER(idle)·VERIFIER(working).
    const taskA = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: taskA.id,
    };
    store.state.sessions["verifier-1"] = {
      role: "verifier",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["v1"],
      activeSessionId: "v1",
      switchedOnce: false,
      task: taskA.id,
    };
    sessions.register("planner-1", "idle");
    sessions.register("verifier-1", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");

    // PLANNER Stop → 행 3 hold (parked).
    let replyP: Reply | null = null;
    orchestrator.handleStop("planner-1", { session_id: "p1" }, (r) => (replyP = r), () => {});
    expect(sessions.stateOf("planner-1")).toBe("parked");

    // VERIFIER PASS Stop → 행 8: notify pass-v1 + PLANNER block + todo-v1 기록.
    fs.writeFileSync(path.join(taskDir, "plan-v1-verify.md"), "# verify\n\n판정: PASS\n");
    orchestrator.handleStop("verifier-1", { session_id: "v1" }, () => {}, () => {});
    expect(store.readTaskEvents(taskA.id).some((e) => e.type === "notify" && e.key === "pass-v1")).toBe(true);
    expect(taskA.record.instructed).toContain("todo-v1");

    // A의 undelivered (이전 REVISE 주기 잔여 — 직접 설정).
    taskA.undelivered.push({ role: "planner", text: "이전 지시" });

    // A 종료 → B 시작.
    orchestrator.closeTask(taskA.id);
    const rB = orchestrator.newTask("EWE");
    expect(rB.ok).toBe(true);
    orchestrator.relaunch(rB.taskId!, "planner", "new");
    const taskB = store.state.tasks[rB.taskId!]!;
    expect(taskB.record.notified).toEqual([]);
    expect(taskB.record.instructed).toEqual([]);
    expect(taskB.undelivered).toEqual([]);
    // A의 undelivered는 B의 pendingAction에 없음.
    expect(orchestrator.pendingAction(taskB)).toEqual({ kind: "describe" });

    // 작업 B — 같은 plan-v1 PASS → pass-v1 notify와 PLANNER block이 다시 나옴.
    const folderB = "261111-w6b";
    fs.mkdirSync(path.join(plansDir, folderB), { recursive: true });
    fs.writeFileSync(path.join(plansDir, folderB, "plan-v1.md"), "Status: IN_REVIEW\n");
    fs.writeFileSync(path.join(plansDir, folderB, "plan-v1-verify.md"), "# verify\n\n판정: PASS\n");
    store.state.sessions["verifier-b"] = {
      role: "verifier",
      project: "EWE",
      folder: folderB,
      launchedAt: 0,
      sessionIds: ["vb"],
      activeSessionId: "vb",
      switchedOnce: false,
      task: taskB.id,
    };
    sessions.register("verifier-b", "working");
    taskB.assigned.verifier = "verifier-b";

    // PLANNER Stop → W1 bind + 행 4p(미기록) → block.
    const planKeyB = taskB.assigned.planner!;
    let replyB: Reply | null = null;
    orchestrator.handleStop(planKeyB, { session_id: "s2" }, (r) => (replyB = r), () => {});
    expect(taskB.folder).toBe(folderB);
    expect(replyB).toEqual({ action: "block", reason: instructionApproveAndTodo(1) });

    // VERIFIER Stop → 행 8: pass-v1 notify 다시 (B의 record는 비어 있음). 각 작업 파일에 기록 (T5).
    orchestrator.handleStop("verifier-b", { session_id: "vb" }, () => {}, () => {});
    const aPass = store.readTaskEvents(taskA.id).filter((e) => e.type === "notify" && e.key === "pass-v1");
    const bPass = store.readTaskEvents(taskB.id).filter((e) => e.type === "notify" && e.key === "pass-v1");
    expect(aPass.length + bPass.length).toBeGreaterThanOrEqual(2);

    env.cleanup();
  });
});

// T7 — 표시 상태 계산 (assignedDisplay, plan-v3 §3 B 규칙 1~6).
describe("T7 — 표시 상태 (assignedDisplay)", () => {
  it("배정 없음 → null", () => {
    const env = setup();
    const { orchestrator } = env;
    const task = seedTask(env.store, { folder: "261111-alpha" }); // assigned.planner·verifier null
    const st = orchestrator.getState(task.id);
    expect(st.assignedDisplay.planner).toBeNull();
    expect(st.assignedDisplay.verifier).toBeNull();
    env.cleanup();
  });

  it("detached(미등록) → disconnected", () => {
    const env = setup();
    const { orchestrator } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    // planner-1 미등록 → stateOf undefined → detached → disconnected.
    expect(orchestrator.getState(task.id).assignedDisplay.planner).toBe("disconnected");
    env.cleanup();
  });

  it("working → working", () => {
    const env = setup();
    const { orchestrator, sessions } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    sessions.register("planner-1", "working");
    expect(orchestrator.getState(task.id).assignedDisplay.planner).toBe("working");
    env.cleanup();
  });

  it("parked → waiting", () => {
    const env = setup();
    const { orchestrator, sessions } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    sessions.register("planner-1", "parked");
    expect(orchestrator.getState(task.id).assignedDisplay.planner).toBe("waiting");
    env.cleanup();
  });

  it("unbound(새 작업 PLANNER) → your-turn", () => {
    const env = setup();
    const { orchestrator, sessions } = env;
    const task = seedTask(env.store, {
      folder: null,
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    sessions.register("planner-1", "unbound");
    expect(orchestrator.getState(task.id).assignedDisplay.planner).toBe("your-turn");
    env.cleanup();
  });

  it("PLANNER idle + decision → your-turn", () => {
    const env = setup();
    const { orchestrator, sessions, taskDir } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    sessions.register("planner-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: NEEDS_DECISION\n"); // pendingAction → decision
    expect(orchestrator.getState(task.id).assignedDisplay.planner).toBe("your-turn");
    env.cleanup();
  });

  it("VERIFIER idle + decision → idle (decision은 PLANNER 대상)", () => {
    const env = setup();
    const { orchestrator, sessions, taskDir } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
    });
    sessions.register("planner-1", "idle");
    sessions.register("verifier-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: NEEDS_DECISION\n"); // pendingAction → decision
    const st = orchestrator.getState(task.id);
    expect(st.assignedDisplay.planner).toBe("your-turn");
    expect(st.assignedDisplay.verifier).toBe("idle");
    env.cleanup();
  });

  it("VERIFIER idle + deliver(verifier) → your-turn", () => {
    const env = setup();
    const { orchestrator, sessions } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
      undelivered: [{ role: "verifier", text: "지시 문장" }], // pendingAction → deliver(verifier)
    });
    sessions.register("planner-1", "idle");
    sessions.register("verifier-1", "idle");
    expect(orchestrator.getState(task.id).assignedDisplay.verifier).toBe("your-turn");
    env.cleanup();
  });
});

describe("T5 — pendingAction (todo-gate·coder·done)", () => {
  it("TODO_READY + todo-v5-verify REVISE·todo-v6 없음 → { kind: 'todo-gate', n: 5 }", () => {
    const env = setup();
    const { orchestrator, taskDir } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: TODO_READY\n");
    fs.writeFileSync(path.join(taskDir, "todo-v5.md"), "- [ ] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v5-verify.md"), "# verify\n\n판정: REVISE\n");
    expect(orchestrator.pendingAction(task)).toEqual({ kind: "todo-gate", n: 5 });
    env.cleanup();
  });

  it("todo-v6 존재 → null (다음 버전이 이미 시작됨)", () => {
    const env = setup();
    const { orchestrator, taskDir } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: TODO_READY\n");
    fs.writeFileSync(path.join(taskDir, "todo-v5.md"), "- [ ] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v5-verify.md"), "# verify\n\n판정: REVISE\n");
    fs.writeFileSync(path.join(taskDir, "todo-v6.md"), "- [ ] T1\n");
    expect(orchestrator.pendingAction(task)).toBeNull();
    env.cleanup();
  });

  it("IN_PROGRESS + coder idle → { kind: 'coder' }", () => {
    const env = setup();
    const { orchestrator, sessions, taskDir } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: null, coder: "coder-1" },
    });
    sessions.register("coder-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_PROGRESS\n");
    expect(orchestrator.pendingAction(task)).toEqual({ kind: "coder" });
    env.cleanup();
  });

  it("IN_PROGRESS + coder working → null", () => {
    const env = setup();
    const { orchestrator, sessions, taskDir } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: null, coder: "coder-1" },
    });
    sessions.register("coder-1", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_PROGRESS\n");
    expect(orchestrator.pendingAction(task)).toBeNull();
    env.cleanup();
  });

  it("DONE + checklist → { kind: 'done', t: 1 }", () => {
    const env = setup();
    const { orchestrator, taskDir } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: DONE\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [ ] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-checklist.md"), "- [ ] 확인\n");
    expect(orchestrator.pendingAction(task)).toEqual({ kind: "done", t: 1, commit: "none" });
    env.cleanup();
  });

  it("DONE + checklist 없음 → null (PLANNER 작성 중)", () => {
    const env = setup();
    const { orchestrator, taskDir } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: DONE\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [ ] T1\n");
    expect(orchestrator.pendingAction(task)).toBeNull();
    env.cleanup();
  });

  it("assignedDisplay.coder — IN_PROGRESS + coder idle → your-turn", () => {
    const env = setup();
    const { orchestrator, sessions, taskDir } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: null, coder: "coder-1" },
    });
    sessions.register("coder-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_PROGRESS\n");
    expect(orchestrator.getState(task.id).assignedDisplay.coder).toBe("your-turn");
    env.cleanup();
  });

  it("DONE + checklist + planner idle → planner idle (done은 대상 없음)", () => {
    const env = setup();
    const { orchestrator, sessions, taskDir } = env;
    const task = seedTask(env.store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    sessions.register("planner-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: DONE\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [ ] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-checklist.md"), "- [ ] 확인\n");
    const st = orchestrator.getState(task.id);
    expect(st.pendingAction).toEqual({ kind: "done", t: 1, commit: "none" });
    expect(st.assignedDisplay.planner).toBe("idle");
    env.cleanup();
  });
});

describe("T8 — Windows 토스트", () => {
  it("warn → 토스트, pass-v1·done info → 없음, undeliverable·checklist info → 있음", () => {
    const env = setup();
    const { orchestrator, toasts } = env;

    orchestrator.emitNotify(null, "gate-v5", "warn", "x");
    expect(toasts).toEqual(["x"]);

    orchestrator.emitNotify(null, "pass-v1", "info", "y");
    expect(toasts).toEqual(["x"]);

    orchestrator.emitNotify(null, "undeliverable-planner", "info", "z");
    orchestrator.emitNotify(null, "done-v1", "info", "w");
    orchestrator.emitNotify(null, "checklist-v1", "info", "c");
    expect(toasts).toEqual(["x", "z", "c"]);

    env.cleanup();
  });

  it("config.toast = false → warn도 토스트 없음", () => {
    const env = setup();
    const { orchestrator, toasts } = env;
    env.config.toast = false;
    orchestrator.emitNotify(null, "gate-v5", "warn", "x");
    expect(toasts).toEqual([]);
    env.cleanup();
  });
});

describe("shouldToast", () => {
  it("warn → true, pass-v1 info → false, undeliverable-·commit-plan-·checklist- info → true, committed-v1 → false", () => {
    expect(shouldToast("warn", "gate-v5")).toBe(true);
    expect(shouldToast("info", "pass-v1")).toBe(false);
    expect(shouldToast("info", "undeliverable-planner")).toBe(true);
    expect(shouldToast("info", "done-v1")).toBe(false);
    expect(shouldToast("info", "commit-plan-v1")).toBe(true);
    expect(shouldToast("info", "committed-v1")).toBe(false);
    expect(shouldToast("info", "checklist-v1")).toBe(true);
  });
});

describe("이벤트 문구 2000자 (M2 polish §3 A)", () => {
  it("긴 last_assistant_message(2500자) → stop 이벤트 message 길이 2000", () => {
    const env = setup();
    const { orchestrator, store, sessions } = env;
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder: null,
      launchedAt: 0,
      sessionIds: [],
      activeSessionId: null,
      switchedOnce: false,
      task: null,
    };
    sessions.register("planner-1", "idle");
    orchestrator.handleStop("planner-1", { last_assistant_message: "가".repeat(2500) }, () => {}, () => {});
    const stop = store.readEvents().find((e) => e.type === "stop" && e.sessionKey === "planner-1");
    expect(stop).toBeDefined();
    expect(String(stop!.message).length).toBe(2000);
    env.cleanup();
  });
});

describe("타임라인 비우기 (M2 polish §3 C, T4 작업별)", () => {
  it("clearTimeline → 그 작업 events 비어지고 기록 파일은 유지, 이후 이벤트만 보임, hub에 state 1회", () => {
    const env = setup();
    const { orchestrator, store } = env;
    const task = seedTask(store);

    // stop·launch 등 작업 이벤트는 그 작업 파일에 (T4).
    store.appendTaskEvent(task.id, { type: "stop", sessionKey: "s1" });
    store.appendTaskEvent(task.id, { type: "launch", role: "verifier", sessionKey: "v1" });
    store.appendTaskEvent(task.id, { type: "reply", sessionKey: "s1", action: "allow" });
    expect(orchestrator.getState(task.id).events).toHaveLength(3);

    const writes: string[] = [];
    orchestrator.getHub().add({ write: (raw) => writes.push(raw), close: () => {} });
    const r = orchestrator.clearTimeline(task.id);
    expect(r.ok).toBe(true);
    expect(orchestrator.getState(task.id).events).toEqual([]);
    // 작업 파일 유지 — clear-timeline 표식만 추가 (4줄).
    expect(store.readTaskEvents(task.id)).toHaveLength(4);
    expect(writes).toHaveLength(1);
    expect(writes[0].startsWith("event: state\n")).toBe(true);

    store.appendTaskEvent(task.id, { type: "stop", sessionKey: "s2" });
    const events = orchestrator.getState(task.id).events;
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("stop");
    env.cleanup();
  });
});

// T4 — 작업별 이벤트 기록 (완료 조건).
describe("T4 — 작업별 이벤트", () => {
  it("작업 A의 Stop·reply는 A 파일에만, B의 getState().events·전역에는 없음", () => {
    const env = setup();
    const { orchestrator, store, sessions } = env;
    const taskA = seedTask(store, { assigned: { planner: "planner-1", verifier: null, coder: null } });
    const taskB = seedTask(store, { assigned: { planner: "planner-2", verifier: null, coder: null } });
    store.state.sessions["planner-1"] = { role: "planner", project: "EWE", folder: null, launchedAt: 0, sessionIds: ["p1"], activeSessionId: "p1", switchedOnce: false, task: taskA.id };
    store.state.sessions["planner-2"] = { role: "planner", project: "EWE", folder: null, launchedAt: 0, sessionIds: ["p2"], activeSessionId: "p2", switchedOnce: false, task: taskB.id };
    sessions.register("planner-1", "idle");
    sessions.register("planner-2", "idle");

    // A의 세션 Stop → stop·reply는 A 파일.
    orchestrator.handleStop("planner-1", { session_id: "p1" }, () => {}, () => {});
    const aEvents = store.readTaskEvents(taskA.id);
    expect(aEvents.some((e) => e.type === "stop" && e.sessionKey === "planner-1")).toBe(true);
    expect(aEvents.some((e) => e.type === "reply" && e.sessionKey === "planner-1")).toBe(true);

    // B의 getState().events에는 A의 이벤트 없음 (B 파일 비어 있음). 전역에도 없음.
    expect(orchestrator.getState(taskB.id).events).toEqual([]);
    expect(store.readEvents().some((e) => e.type === "stop" && e.sessionKey === "planner-1")).toBe(false);

    env.cleanup();
  });

  it("배정 안 된(작업 없는) 세션 Stop은 전역 events.jsonl", () => {
    const env = setup();
    const { orchestrator, store } = env;
    // task null — 배정 안 된 세션.
    store.state.sessions["orphan-1"] = { role: "planner", project: "EWE", folder: null, launchedAt: 0, sessionIds: [], activeSessionId: null, switchedOnce: false, task: null };

    orchestrator.handleStop("orphan-1", { session_id: "" }, () => {}, () => {});

    expect(store.readEvents().some((e) => e.type === "stop" && e.sessionKey === "orphan-1")).toBe(true);
    env.cleanup();
  });

  it("종료된 작업 세션의 이후 이벤트는 전역 파일 (작업 파일에는 close-task만)", () => {
    const env = setup();
    const { orchestrator, store, sessions } = env;
    const taskA = seedTask(store, { assigned: { planner: "planner-1", verifier: null, coder: null } });
    store.state.sessions["planner-1"] = { role: "planner", project: "EWE", folder: null, launchedAt: 0, sessionIds: ["p1"], activeSessionId: "p1", switchedOnce: false, task: taskA.id };
    sessions.register("planner-1", "idle");

    // 작업 종료 — 세션의 task 필드는 그대로(taskA.id)지만 tasks에서 삭제됨.
    orchestrator.closeTask(taskA.id);
    expect(store.state.tasks[taskA.id]).toBeUndefined();

    // 이후 Stop → tasks에 없으므로 전역 파일.
    orchestrator.handleStop("planner-1", { session_id: "p1" }, () => {}, () => {});
    expect(store.readEvents().some((e) => e.type === "stop" && e.sessionKey === "planner-1")).toBe(true);
    const aEvents = store.readTaskEvents(taskA.id);
    expect(aEvents.some((e) => e.type === "stop")).toBe(false);
    expect(aEvents.some((e) => e.type === "close-task")).toBe(true);

    env.cleanup();
  });

  it("clearTimeline(A)은 B 타임라인에 영향 없음", () => {
    const env = setup();
    const { orchestrator, store } = env;
    const taskA = seedTask(store);
    const taskB = seedTask(store);
    store.appendTaskEvent(taskA.id, { type: "stop", sessionKey: "a1" });
    store.appendTaskEvent(taskB.id, { type: "stop", sessionKey: "b1" });

    orchestrator.clearTimeline(taskA.id);

    expect(orchestrator.getState(taskA.id).events).toEqual([]);
    expect(orchestrator.getState(taskB.id).events).toHaveLength(1);
    expect(orchestrator.getState(taskB.id).events[0].sessionKey).toBe("b1");

    env.cleanup();
  });

  it("같은 작업 getState를 다시 부르면 지난 기록 그대로", () => {
    const env = setup();
    const { orchestrator, store } = env;
    const taskA = seedTask(store);
    store.appendTaskEvent(taskA.id, { type: "stop", sessionKey: "a1" });
    store.appendTaskEvent(taskA.id, { type: "reply", sessionKey: "a1", action: "allow" });

    const first = orchestrator.getState(taskA.id).events;
    const second = orchestrator.getState(taskA.id).events;
    expect(second).toEqual(first);
    expect(second).toHaveLength(2);

    env.cleanup();
  });
});

// T5 — 상태·알림을 작업 채널에만, lobby(unattached) 채널 추가 (완료 조건).
describe("T5 — 작업 채널·lobby", () => {
  function fakeClient(onWrite?: (raw: string) => void) {
    return { write: (raw: string) => onWrite?.(raw), close: () => {} };
  }

  it("작업 A의 state·notify는 A 클라이언트에만, B에는 없음", () => {
    const env = setup();
    const { orchestrator, store } = env;
    const taskA = seedTask(store, { assigned: { planner: "planner-1", verifier: null, coder: null } });
    const taskB = seedTask(store, { assigned: { planner: "planner-2", verifier: null, coder: null } });
    store.state.sessions["planner-1"] = { role: "planner", project: "EWE", folder: null, launchedAt: 0, sessionIds: ["p1"], activeSessionId: "p1", switchedOnce: false, task: taskA.id };

    const a: string[] = [];
    const b: string[] = [];
    const hub = orchestrator.getHub();
    hub.add(fakeClient((s) => a.push(s)), taskA.id);
    hub.add(fakeClient((s) => b.push(s)), taskB.id);

    // A에 notify — A 채널에만.
    orchestrator.emitNotify(taskA, "gate-v1", "warn", "x");
    expect(a.filter((s) => s.startsWith("event: notify\n"))).toHaveLength(1);
    expect(b).toHaveLength(0);

    // A 상태 변경(clearTimeline) — A 채널에만 state, B에는 없음.
    orchestrator.clearTimeline(taskA.id);
    const aState = a.filter((s) => s.startsWith("event: state\n"));
    expect(aState).toHaveLength(1);
    expect(JSON.parse(aState[0].split("data: ")[1]).task.id).toBe(taskA.id);
    expect(b).toHaveLength(0);

    env.cleanup();
  });

  it("lobby 클라이언트는 unattached를 받음 (전역 상태)", () => {
    const env = setup();
    const { orchestrator, store } = env;
    seedTask(store); // 클라이언트 없음 → unattached.
    const lobby: string[] = [];
    orchestrator.getHub().add(fakeClient((s) => lobby.push(s)), null);

    orchestrator.notifyAttachChange();
    expect(lobby).toHaveLength(1);
    const data = JSON.parse(lobby[0].split("data: ")[1]);
    expect(Array.isArray(data.unattached)).toBe(true);
    expect(data.unattached).toHaveLength(1);
    expect(data.unattached[0]).toHaveProperty("id");
    expect(data.unattached[0]).toHaveProperty("project");
    expect(data.unattached[0]).toHaveProperty("startedAt");

    env.cleanup();
  });

  it("A에 클라이언트 부착 시 unattached에서 A 제외, 해제 시 복귀", () => {
    const env = setup();
    const { orchestrator, store } = env;
    const taskA = seedTask(store);
    const hub = orchestrator.getHub();

    expect(orchestrator.getState(null).unattached.map((u) => u.id)).toContain(taskA.id);

    const client = fakeClient();
    hub.add(client, taskA.id);
    expect(orchestrator.getState(null).unattached.map((u) => u.id)).not.toContain(taskA.id);

    hub.remove(client);
    expect(orchestrator.getState(null).unattached.map((u) => u.id)).toContain(taskA.id);

    env.cleanup();
  });

  it("토스트 접두어 — [p/새 작업] , 바인딩 후 [p/<folder>] ", () => {
    const env = setup();
    const { orchestrator, store, toasts } = env;
    const task = seedTask(store); // folder null.

    orchestrator.emitNotify(task, "gate-v1", "warn", "x");
    expect(toasts).toEqual(["[EWE/새 작업] x"]);

    task.folder = "261111-alpha";
    orchestrator.emitNotify(task, "gate-v1", "warn", "y");
    expect(toasts).toEqual(["[EWE/새 작업] x", "[EWE/261111-alpha] y"]);

    env.cleanup();
  });

  it("세션 전환 경고 notify는 그 세션 작업 채널에만 (lobby에는 없음)", () => {
    const env = setup();
    const { orchestrator, store, sessions } = env;
    const taskA = seedTask(store, { assigned: { planner: "planner-1", verifier: null, coder: null } });
    store.state.sessions["planner-1"] = { role: "planner", project: "EWE", folder: null, launchedAt: 0, sessionIds: ["p1"], activeSessionId: "p1", switchedOnce: false, task: taskA.id };
    sessions.register("planner-1", "working");

    const a: string[] = [];
    const lobby: string[] = [];
    const hub = orchestrator.getHub();
    hub.add(fakeClient((s) => a.push(s)), taskA.id);
    hub.add(fakeClient((s) => lobby.push(s)), null);

    // 첫 Stop(p1) → 등록·파킹. 두 번째 Stop(p2) → 전환 감지 → onNotify.
    sessions.onStop("planner-1", "p1", () => {}, () => {});
    sessions.onStop("planner-1", "p2", () => {}, () => {});

    const aNotify = a.filter((s) => s.startsWith("event: notify\n"));
    expect(aNotify).toHaveLength(1);
    const data = JSON.parse(aNotify[0].split("data: ")[1]);
    expect(data.key).toBe("switch-planner-1");
    expect(data.level).toBe("warn");
    expect(lobby.filter((s) => s.startsWith("event: notify\n"))).toHaveLength(0);

    env.cleanup();
  });
});

// M3 §3 B·D — 커밋 계획·프로젝트 등록.
describe("M3 — projectIsGit·pendingAction·addProject", () => {
  function doneTask(env: ReturnType<typeof setup>, coderKey: string | null = null): Task {
    const { store, sessions, taskDir, folder } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: null, verifier: null, coder: coderKey },
    });
    if (coderKey) {
      store.state.sessions[coderKey] = {
        role: "coder",
        project: "EWE",
        folder,
        launchedAt: 0,
        sessionIds: ["c1"],
        activeSessionId: "c1",
        switchedOnce: false,
        task: task.id,
      };
      sessions.register(coderKey, "working");
    }
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: DONE\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [ ] T1\n");
    return task;
  }

  it("projectIsGit — gitInfo { branch: 'main' }이면 CODER DONE Stop에서 CODER block(instructionCommitPlan), null이면 없음", () => {
    const env = setup({ gitInfo: () => ({ branch: "main" }) });
    doneTask(env, "coder-1");
    let reply: Reply | null = null;
    env.orchestrator.handleStop("coder-1", { session_id: "c1" }, (r) => (reply = r), () => {});
    expect(reply).toEqual({ action: "block", reason: instructionCommitPlan(1) });
    env.cleanup();

    const env2 = setup();
    doneTask(env2, "coder-1");
    let reply2: Reply | null = null;
    env2.orchestrator.handleStop("coder-1", { session_id: "c1" }, (r) => (reply2 = r), () => {});
    expect(reply2).toEqual({ action: "allow" });
    env2.cleanup();
  });

  it("pendingAction — DONE + checklist + git: 계획 없음 → commit 'none', 계획만 → 'planned', 로그 있음 → 'planned'(완료 미판정)", () => {
    const env = setup({ gitInfo: () => ({ branch: "main" }) });
    const task = doneTask(env);
    const { orchestrator, taskDir } = env;
    fs.writeFileSync(path.join(taskDir, "todo-v1-checklist.md"), "- [ ] 확인\n");

    expect(orchestrator.pendingAction(task)).toEqual({ kind: "done", t: 1, commit: "none" });

    fs.writeFileSync(path.join(taskDir, "todo-v1-commit.md"), "# todo-v1 커밋 계획\n## 커밋 1\n- 메시지: m\n");
    expect(orchestrator.pendingAction(task)).toEqual({ kind: "done", t: 1, commit: "planned" });

    fs.appendFileSync(path.join(taskDir, "todo-v1-commit.md"), "## 커밋 로그\n- abc1234 m\n");
    expect(orchestrator.pendingAction(task)).toEqual({ kind: "done", t: 1, commit: "planned" });

    env.cleanup();
  });

  it("pendingAction — ## 커밋 로그·해시 줄 있는 계획 + 체크리스트 + git → commit 'planned', coder idle → assignedDisplay.coder your-turn", () => {
    const env = setup({ gitInfo: () => ({ branch: "main" }) });
    const task = doneTask(env, "coder-1");
    const { orchestrator, sessions, taskDir } = env;
    sessions.register("coder-1", "idle");
    fs.writeFileSync(path.join(taskDir, "todo-v1-checklist.md"), "- [ ] 확인\n");
    fs.writeFileSync(
      path.join(taskDir, "todo-v1-commit.md"),
      "# todo-v1 커밋 계획\n## 커밋 1\n- 메시지: m\n- 파일: a.ts\n## 커밋 로그\n- abc1234 m\n",
    );
    const st = orchestrator.getState(task.id);
    expect(st.pendingAction).toEqual({ kind: "done", t: 1, commit: "planned" });
    expect(st.assignedDisplay.coder).toBe("your-turn");
    env.cleanup();
  });

  it("pendingAction — checklist 없음 + 계획만 → { kind: 'commit', t: 1 }, checklist 없음 + 로그 있음 → { kind: 'commit', t: 1 }(완료 미판정), git 아님 + 계획 파일 있음 → commit 'none'", () => {
    const env = setup({ gitInfo: () => ({ branch: "main" }) });
    const task = doneTask(env);
    const { orchestrator, taskDir } = env;
    fs.writeFileSync(path.join(taskDir, "todo-v1-commit.md"), "# todo-v1 커밋 계획\n## 커밋 1\n- 메시지: m\n");

    expect(orchestrator.pendingAction(task)).toEqual({ kind: "commit", t: 1 });

    fs.appendFileSync(path.join(taskDir, "todo-v1-commit.md"), "## 커밋 로그\n- abc1234 m\n");
    expect(orchestrator.pendingAction(task)).toEqual({ kind: "commit", t: 1 });

    env.cleanup();

    const env2 = setup();
    const task2 = doneTask(env2);
    fs.writeFileSync(path.join(env2.taskDir, "todo-v1-checklist.md"), "- [ ] 확인\n");
    fs.writeFileSync(path.join(env2.taskDir, "todo-v1-commit.md"), "# todo-v1 커밋 계획\n## 커밋 1\n- 메시지: m\n");
    expect(env2.orchestrator.pendingAction(task2)).toEqual({ kind: "done", t: 1, commit: "none" });
    env2.cleanup();
  });

  it("assignedDisplay.coder — done.commit 'planned' + coder idle → your-turn", () => {
    const env = setup({ gitInfo: () => ({ branch: "main" }) });
    const task = doneTask(env, "coder-1");
    const { orchestrator, sessions, taskDir } = env;
    sessions.register("coder-1", "idle");
    fs.writeFileSync(path.join(taskDir, "todo-v1-checklist.md"), "- [ ] 확인\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-commit.md"), "# todo-v1 커밋 계획\n## 커밋 1\n- 메시지: m\n");
    const st = orchestrator.getState(task.id);
    expect(st.pendingAction).toEqual({ kind: "done", t: 1, commit: "planned" });
    expect(st.assignedDisplay.coder).toBe("your-turn");
    env.cleanup();
  });

  it("addProject — 성공(파일·메모리·projectInfo·SSE state 1회), 중복 409, 없는 경로 400, protectedPaths 형식 오류 400, updateConfig false → 500·메모리 그대로", () => {
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "aism-cfg-"));
    const cfgPath = path.join(cfgDir, "config.json");
    fs.copyFileSync(path.join(AISM_ROOT, "aism.config.example.json"), cfgPath);
    const env = setup({ configPath: cfgPath });
    const { orchestrator, config } = env;

    const writes: string[] = [];
    orchestrator.getHub().add({ write: (raw) => writes.push(raw), close: () => {} });

    // 성공 — 설정 파일·메모리·projectInfo·SSE state 1회.
    const r1 = orchestrator.addProject({
      name: "NewProj",
      root: env.root,
      plansDir: ".claude/plans",
      protectedPaths: ["a/**"],
      roleOverlay: "roles/overlay.md",
    });
    expect(r1).toEqual({ status: 200, payload: { ok: true } });
    const fileData = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { projects: Record<string, unknown> };
    expect(fileData.projects.NewProj).toEqual({
      root: env.root,
      plansDir: ".claude/plans",
      protectedPaths: ["a/**"],
      roleOverlay: "roles/overlay.md",
    });
    expect(config.projects.NewProj).toEqual({
      root: env.root,
      plansDir: ".claude/plans",
      protectedPaths: ["a/**"],
      roleOverlay: "roles/overlay.md",
    });
    expect(orchestrator.getState(null).projectInfo["NewProj"]).toBeDefined();
    expect(writes.filter((w) => w.startsWith("event: state\n"))).toHaveLength(1);

    // 중복 이름 → 409.
    const r2 = orchestrator.addProject({ name: "NewProj", root: env.root });
    expect(r2).toEqual({ status: 409, payload: { error: "project exists" } });

    // 없는 경로 → 400.
    const r3 = orchestrator.addProject({ name: "NoDir", root: path.join(env.root, "no-such-dir") });
    expect(r3).toEqual({ status: 400, payload: { error: "root not found" } });

    // protectedPaths 형식 오류 → 400.
    const r4 = orchestrator.addProject({ name: "BadProt", root: env.root, protectedPaths: ["ok", 1] });
    expect(r4).toEqual({ status: 400, payload: { error: "protectedPaths must be string array" } });

    env.cleanup();
    fs.rmSync(cfgDir, { recursive: true, force: true });

    // updateConfig false → 500, config.projects 그대로.
    const cfgDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "aism-cfg-"));
    const cfgPath2 = path.join(cfgDir2, "config.json");
    fs.copyFileSync(path.join(AISM_ROOT, "aism.config.example.json"), cfgPath2);
    const env2 = setup({ configPath: cfgPath2, updateConfig: () => false });
    const before = Object.keys(env2.config.projects).length;
    const r5 = env2.orchestrator.addProject({ name: "FailProj", root: env2.root });
    expect(r5).toEqual({ status: 500, payload: { error: "save failed" } });
    expect(Object.keys(env2.config.projects)).toHaveLength(before);
    env2.cleanup();
    fs.rmSync(cfgDir2, { recursive: true, force: true });
  });
});

// M3 polish §3 C — 프로젝트 제외.
describe("removeProject (M3 polish §3 C)", () => {
  it("성공(파일·메모리·projectInfo·SSE state 1회), 빈 name 400, 없는 이름 404, 활성 작업 프로젝트 409(파일 그대로), 마지막 제외 후 loadConfig 통과", () => {
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "aism-cfg-"));
    const cfgPath = path.join(cfgDir, "config.json");
    fs.copyFileSync(path.join(AISM_ROOT, "aism.config.example.json"), cfgPath);
    const env = setup({ configPath: cfgPath });
    const { orchestrator, config, store } = env;

    const writes: string[] = [];
    orchestrator.getHub().add({ write: (raw) => writes.push(raw), close: () => {} });

    // 빈 name → 400.
    expect(orchestrator.removeProject({})).toEqual({ status: 400, payload: { error: "name required" } });
    expect(orchestrator.removeProject({ name: "  " })).toEqual({ status: 400, payload: { error: "name required" } });

    // 없는 이름 → 404.
    expect(orchestrator.removeProject({ name: "NoProj" })).toEqual({ status: 404, payload: { error: "unknown project" } });

    // 작업이 있는 프로젝트 → 409 (파일 그대로).
    const task = seedTask(store);
    expect(orchestrator.removeProject({ name: "EWE" })).toEqual({ status: 409, payload: { error: "project in use" } });
    let fileData = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { projects: Record<string, unknown> };
    expect(fileData.projects.EWE).toBeDefined();
    delete store.state.tasks[task.id];

    // 성공 → 200, 설정 파일·메모리·projectInfo에서 빠짐, SSE state 1회.
    const r = orchestrator.removeProject({ name: "EWE" });
    expect(r).toEqual({ status: 200, payload: { ok: true } });
    fileData = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { projects: Record<string, unknown> };
    expect(fileData.projects.EWE).toBeUndefined();
    expect(config.projects.EWE).toBeUndefined();
    expect(orchestrator.getState(null).projectInfo["EWE"]).toBeUndefined();
    expect(writes.filter((w) => w.startsWith("event: state\n"))).toHaveLength(1);

    // 마지막 프로젝트 제외 후 설정 파일이 loadConfig 통과.
    loadConfig(cfgPath);

    env.cleanup();
    fs.rmSync(cfgDir, { recursive: true, force: true });

    // updateConfig false → 500, config.projects 그대로.
    const cfgDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "aism-cfg-"));
    const cfgPath2 = path.join(cfgDir2, "config.json");
    fs.copyFileSync(path.join(AISM_ROOT, "aism.config.example.json"), cfgPath2);
    const env2 = setup({ configPath: cfgPath2, updateConfig: () => false });
    const before = Object.keys(env2.config.projects).length;
    const r5 = env2.orchestrator.removeProject({ name: "EWE" });
    expect(r5).toEqual({ status: 500, payload: { error: "save failed" } });
    expect(Object.keys(env2.config.projects)).toHaveLength(before);
    env2.cleanup();
    fs.rmSync(cfgDir2, { recursive: true, force: true });
  });
});

// T3 — 여러 작업 동시 상태 (완료 조건).
describe("T3 — 멀티 작업", () => {
  it("두 작업 동시 handleStop — 각자 배정 게이트·평가 (A allow, B block, 서로 기록 안 섞임)", () => {
    const env = setup();
    const { orchestrator, store, sessions, taskDir, plansDir } = env;
    const taskA = seedTask(store, {
      folder: "261111-alpha",
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    const taskB = seedTask(store, {
      folder: "261111-beta",
      assigned: { planner: "planner-2", verifier: null, coder: null },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder: "261111-alpha",
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: taskA.id,
    };
    store.state.sessions["planner-2"] = {
      role: "planner",
      project: "EWE",
      folder: "261111-beta",
      launchedAt: 0,
      sessionIds: ["p2"],
      activeSessionId: "p2",
      switchedOnce: false,
      task: taskB.id,
    };
    sessions.register("planner-1", "idle");
    sessions.register("planner-2", "idle");

    // A: IN_REVIEW + verify REVISE → 행 4 allow. B: IN_REVIEW + verify PASS(미기록) → 행 4p block.
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");
    fs.writeFileSync(path.join(taskDir, "plan-v1-verify.md"), "# verify\n\n판정: REVISE\n");
    const betaDir = path.join(plansDir, "261111-beta");
    fs.mkdirSync(betaDir, { recursive: true });
    fs.writeFileSync(path.join(betaDir, "plan-v1.md"), "Status: IN_REVIEW\n");
    fs.writeFileSync(path.join(betaDir, "plan-v1-verify.md"), "# verify\n\n판정: PASS\n");

    let replyA: Reply | null = null;
    orchestrator.handleStop("planner-1", { session_id: "p1" }, (r) => (replyA = r), () => {});
    expect(replyA).toEqual({ action: "allow" });
    expect(taskA.record.instructed).toEqual([]);

    let replyB: Reply | null = null;
    orchestrator.handleStop("planner-2", { session_id: "p2" }, (r) => (replyB = r), () => {});
    expect(replyB).toEqual({ action: "block", reason: instructionApproveAndTodo(1) });
    expect(taskB.record.instructed).toContain("todo-v1");
    // A의 기록은 B의 Stop으로 바뀌지 않음.
    expect(taskA.record.instructed).toEqual([]);

    env.cleanup();
  });

  it("newTask — 같은 프로젝트 folder-null 작업 존재 시 409, 다른 프로젝트는 성공", () => {
    const env = setup();
    const { orchestrator, store, config } = env;

    const r1 = orchestrator.newTask("EWE");
    expect(r1.ok).toBe(true);
    expect(store.state.tasks[r1.taskId!].folder).toBeNull();

    // 같은 프로젝트의 두 번째 folder-null 작업 → 409.
    const r2 = orchestrator.newTask("EWE");
    expect(r2).toEqual({ ok: false, status: 409, error: "project has a new task" });

    // 다른 프로젝트 → 성공.
    config.projects["EWE2"] = { root: env.root, plansDir: ".claude/plans", protectedPaths: [] };
    const r3 = orchestrator.newTask("EWE2");
    expect(r3.ok).toBe(true);
    expect(store.state.tasks[r3.taskId!].project).toBe("EWE2");
    expect(Object.keys(store.state.tasks)).toHaveLength(2);

    env.cleanup();
  });

  it("바인딩 — 같은 프로젝트 다른 작업의 folder 제외 후 1개면 bind", () => {
    const env = setup();
    const { orchestrator, store, sessions, taskDir, plansDir } = env;
    const past = Date.now() - 100000;
    const taskA = seedTask(store, {
      folder: "261111-alpha",
      startedAt: past,
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    const taskB = seedTask(store, {
      folder: null,
      startedAt: past,
      assigned: { planner: "planner-2", verifier: null, coder: null },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder: "261111-alpha",
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: taskA.id,
    };
    store.state.sessions["planner-2"] = {
      role: "planner",
      project: "EWE",
      folder: null,
      launchedAt: 0,
      sessionIds: ["p2"],
      activeSessionId: "p2",
      switchedOnce: false,
      task: taskB.id,
    };
    sessions.register("planner-1", "idle");
    sessions.register("planner-2", "unbound");

    // 두 폴더 모두 startedAt 이후 생성 — findNewPlanV1이 둘 다 찾음.
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: DRAFT\n");
    const betaDir = path.join(plansDir, "261111-beta");
    fs.mkdirSync(betaDir, { recursive: true });
    fs.writeFileSync(path.join(betaDir, "plan-v1.md"), "Status: DRAFT\n");

    // B의 PLANNER Stop — A의 folder("261111-alpha") 제외 후 "261111-beta"만 남음 → bind.
    orchestrator.handleStop("planner-2", { session_id: "p2" }, () => {}, () => {});
    expect(taskB.folder).toBe("261111-beta");
    expect(taskA.folder).toBe("261111-alpha");

    env.cleanup();
  });

  it("relaunch·closeTask·clearTimeline — 없는 ID → 404 unknown task", () => {
    const env = setup();
    const { orchestrator } = env;
    expect(orchestrator.relaunch("t-none", "planner")).toEqual({ ok: false, status: 404, error: "unknown task" });
    expect(orchestrator.closeTask("t-none")).toEqual({ ok: false, status: 404, error: "unknown task" });
    expect(orchestrator.clearTimeline("t-none")).toEqual({ ok: false, status: 404, error: "unknown task" });
    env.cleanup();
  });

  it("closeTask — 그 작업만 삭제 (다른 작업 유지)", () => {
    const env = setup();
    const { orchestrator, store } = env;
    const taskA = seedTask(store);
    const taskB = seedTask(store);

    const r = orchestrator.closeTask(taskA.id);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(store.state.tasks[taskA.id]).toBeUndefined();
    expect(store.state.tasks[taskB.id]).toBeDefined();

    env.cleanup();
  });

  it("getState(id).sessions — 그 작업 assigned 키만", () => {
    const env = setup();
    const { orchestrator, store } = env;
    const taskA = seedTask(store, {
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
    });
    const taskB = seedTask(store, {
      assigned: { planner: null, verifier: null, coder: "coder-1" },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder: null,
      launchedAt: 0,
      sessionIds: [],
      activeSessionId: null,
      switchedOnce: false,
      task: taskA.id,
    };
    store.state.sessions["verifier-1"] = {
      role: "verifier",
      project: "EWE",
      folder: null,
      launchedAt: 0,
      sessionIds: [],
      activeSessionId: null,
      switchedOnce: false,
      task: taskA.id,
    };
    store.state.sessions["coder-1"] = {
      role: "coder",
      project: "EWE",
      folder: null,
      launchedAt: 0,
      sessionIds: [],
      activeSessionId: null,
      switchedOnce: false,
      task: taskB.id,
    };

    const stA = orchestrator.getState(taskA.id);
    expect(Object.keys(stA.sessions).sort()).toEqual(["planner-1", "verifier-1"]);
    const stB = orchestrator.getState(taskB.id);
    expect(Object.keys(stB.sessions)).toEqual(["coder-1"]);

    env.cleanup();
  });
});

describe("T3 — 로컬 모델 대기열 (S-4)", () => {
  // VERIFIER·CODER는 로컬 엔드포인트(ANTHROPIC_BASE_URL), PLANNER는 클라우드.
  const localEndpoints = { cloud: {}, local: { ANTHROPIC_BASE_URL: "http://x" } };

  // 두 작업·두 VERIFIER 세션 준비 — plan-v1 IN_REVIEW + 판정 줄 없는 verify (MALFORMED → block).
  function twoVerifierEnv() {
    const env = setup({ endpoints: localEndpoints });
    const { store, sessions, taskDir, folder } = env;
    const taskA = seedTask(store, { folder, assigned: { planner: null, verifier: "verifier-1", coder: null } });
    const taskB = seedTask(store, { folder, assigned: { planner: null, verifier: "verifier-2", coder: null } });
    addSession(store, "verifier-1", "verifier", taskA, folder);
    addSession(store, "verifier-2", "verifier", taskB, folder);
    sessions.register("verifier-1", "working");
    sessions.register("verifier-2", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");
    fs.writeFileSync(path.join(taskDir, "plan-v1-verify.md"), "# verify\n");
    return { env, taskA, taskB };
  }

  it("A VERIFIER block 사용 중 → B VERIFIER block 대기 → A Stop → B에 block", () => {
    const { env } = twoVerifierEnv();
    const { orchestrator, sessions } = env;

    // A VERIFIER Stop → block 전달 (로컬 사용 중 표시).
    let replyA: Reply | null = null;
    orchestrator.handleStop("verifier-1", { session_id: "v1" }, (r) => (replyA = r), () => {});
    expect(replyA).toEqual({ action: "block", reason: instructionVerdictLine(1) });
    expect(sessions.stateOf("verifier-1")).toBe("working");

    // B VERIFIER Stop → 사용 중 → 미전달·대기 (parked 유지).
    let replyB: Reply | null = null;
    orchestrator.handleStop("verifier-2", { session_id: "v2" }, (r) => (replyB = r), () => {});
    expect(replyB).toBeNull();
    expect(sessions.stateOf("verifier-2")).toBe("parked");

    // A VERIFIER Stop → 해제 → B에 block 전달.
    orchestrator.handleStop("verifier-1", { session_id: "v1" }, () => {}, () => {});
    expect(replyB).toEqual({ action: "block", reason: instructionVerdictLine(1) });
    expect(sessions.stateOf("verifier-2")).toBe("working");

    env.cleanup();
  });

  it("대기 중 대상이 idle이면 차례에 undelivered", () => {
    const { env, taskB } = twoVerifierEnv();
    const { orchestrator, sessions } = env;

    orchestrator.handleStop("verifier-1", { session_id: "v1" }, () => {}, () => {}); // A → 사용 중
    orchestrator.handleStop("verifier-2", { session_id: "v2" }, () => {}, () => {}); // B → 대기

    // 대상이 idle → 차례에 undelivered.
    sessions.register("verifier-2", "idle");
    let closeCb: (() => void) | null = null;
    sessions.onStop("verifier-1", "v1", () => {}, (cb) => (closeCb = cb));
    closeCb!(); // detached → releaseLocal → drain
    expect(taskB.undelivered).toEqual([{ role: "verifier", text: instructionVerdictLine(1) }]);

    env.cleanup();
  });

  it("같은 작업·역할 재대기 → 최신 text", () => {
    const { env, taskB } = twoVerifierEnv();
    const { orchestrator, sessions, taskDir } = env;

    orchestrator.handleStop("verifier-1", { session_id: "v1" }, () => {}, () => {}); // A → 사용 중
    orchestrator.handleStop("verifier-2", { session_id: "v2" }, () => {}, () => {}); // B → 대기 (v1 판정 지시)

    // plan-v2 추가 → 최신 판정 지시가 바뀜. B 재대기 → 같은 항목 교체.
    fs.writeFileSync(path.join(taskDir, "plan-v2.md"), "Status: IN_REVIEW\n");
    fs.writeFileSync(path.join(taskDir, "plan-v2-verify.md"), "# verify\n");
    orchestrator.handleStop("verifier-2", { session_id: "v2" }, () => {}, () => {});
    const q = internal(orchestrator).localQueue["local"] ?? [];
    expect(q.filter((w) => w.taskId === taskB.id)).toHaveLength(1);
    expect(q.find((w) => w.taskId === taskB.id)?.text).toBe(instructionVerdictLine(2));

    // A Stop → B에 최신 text 전달.
    let replyB: Reply | null = null;
    sessions.onStop("verifier-2", "v2", (r) => (replyB = r), () => {}); // 새 pending으로 재파킹
    orchestrator.handleStop("verifier-1", { session_id: "v1" }, () => {}, () => {});
    expect(replyB).toEqual({ action: "block", reason: instructionVerdictLine(2) });

    env.cleanup();
  });

  it("지시 없는 launch는 사용 중이어도 즉시·사용 중 표시 없음", () => {
    const env = setup({ endpoints: localEndpoints });
    const { orchestrator, store, sessions, taskDir, folder } = env;

    const taskA = seedTask(store, { folder, assigned: { planner: null, verifier: "verifier-1", coder: null } });
    const taskB = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: null } });
    addSession(store, "verifier-1", "verifier", taskA, folder);
    sessions.register("verifier-1", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");
    fs.writeFileSync(path.join(taskDir, "plan-v1-verify.md"), "# verify\n");

    orchestrator.handleStop("verifier-1", { session_id: "v1" }, () => {}, () => {}); // A → 사용 중
    expect(internal(orchestrator).localBusy["local"]).toBe("verifier-1");

    // 지시 없는 launch — 사용 중이어도 즉시 실행, 사용 중 표시는 그대로.
    const key = internal(orchestrator).launchRole(taskB, "verifier");
    expect(key).toBeTruthy();
    expect(taskB.assigned.verifier).toBe(key);
    expect(internal(orchestrator).localBusy["local"]).toBe("verifier-1");

    env.cleanup();
  });

  it("지시 있는 launch 대기 → 해제 후 launch", () => {
    const env = setup({ endpoints: localEndpoints });
    const { orchestrator, store, sessions, taskDir, folder, launchCalls } = env;

    const taskA = seedTask(store, { folder, assigned: { planner: "planner-1", verifier: null, coder: null } });
    const taskB = seedTask(store, { folder, assigned: { planner: "planner-2", verifier: null, coder: null } });
    addSession(store, "planner-1", "planner", taskA, folder);
    addSession(store, "planner-2", "planner", taskB, folder);
    sessions.register("planner-1", "working");
    sessions.register("planner-2", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n"); // verify 없음 → 행 3

    // A PLANNER Stop → VERIFIER launch (지시) → 사용 중.
    orchestrator.handleStop("planner-1", { session_id: "p1" }, () => {}, () => {});
    expect(taskA.assigned.verifier).toBe("verifier-fake-1");
    expect(launchCalls.at(-1)?.firstInstruction).toBe(instructionVerifyPlan(1));

    // B PLANNER Stop → VERIFIER launch 지시 → 사용 중 → 대기.
    orchestrator.handleStop("planner-2", { session_id: "p2" }, () => {}, () => {});
    expect(taskB.assigned.verifier).toBeNull();
    expect(launchCalls).toHaveLength(1);

    // A VERIFIER Stop → 해제 → B VERIFIER launch (지시·배정).
    orchestrator.handleStop("verifier-fake-1", { session_id: "vf1" }, () => {}, () => {});
    expect(taskB.assigned.verifier).toBe("verifier-fake-2");
    const last = launchCalls.at(-1);
    expect(last?.firstInstruction).toBe(instructionVerifyPlan(1));
    expect(last?.task).toBe(taskB.id);

    env.cleanup();
  });

  it("detached 시 해제 — 대기 항목 전달", () => {
    const { env } = twoVerifierEnv();
    const { orchestrator, sessions } = env;

    orchestrator.handleStop("verifier-1", { session_id: "v1" }, () => {}, () => {}); // A → 사용 중
    let replyB: Reply | null = null;
    orchestrator.handleStop("verifier-2", { session_id: "v2" }, (r) => (replyB = r), () => {}); // B → 대기

    // A detached → releaseLocal → B에 block.
    let closeCb: (() => void) | null = null;
    sessions.onStop("verifier-1", "v1", () => {}, (cb) => (closeCb = cb));
    closeCb!();
    expect(sessions.stateOf("verifier-1")).toBe("detached");
    expect(replyB).toEqual({ action: "block", reason: instructionVerdictLine(1) });
    expect(sessions.stateOf("verifier-2")).toBe("working");

    env.cleanup();
  });

  it("closeTask — 종료 작업 대기 항목 삭제·세션 키 해제", () => {
    const { env, taskA, taskB } = twoVerifierEnv();
    const { orchestrator, store } = env;

    orchestrator.handleStop("verifier-1", { session_id: "v1" }, () => {}, () => {}); // A → 사용 중
    let replyB: Reply | null = null;
    orchestrator.handleStop("verifier-2", { session_id: "v2" }, (r) => (replyB = r), () => {}); // B → 대기

    // B 종료 — 대기 항목 삭제, 세션 allow.
    const r = orchestrator.closeTask(taskB.id);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(store.state.tasks[taskB.id]).toBeUndefined();
    expect(replyB).toEqual({ action: "allow" });
    expect((internal(orchestrator).localQueue["local"] ?? []).filter((w) => w.taskId === taskB.id)).toHaveLength(0);

    // A 종료 — 사용 중 표시 해제 (대기 항목 없음).
    const r2 = orchestrator.closeTask(taskA.id);
    expect(r2).toEqual({ ok: true, status: 200 });
    expect(internal(orchestrator).localBusy["local"]).toBeUndefined();

    env.cleanup();
  });

  it("클라우드 역할은 대기열 영향 없음", () => {
    const env = setup({ endpoints: localEndpoints });
    const { orchestrator, store, sessions, taskDir, folder } = env;

    const taskA = seedTask(store, { folder, assigned: { planner: "planner-1", verifier: null, coder: null } });
    const taskB = seedTask(store, { folder, assigned: { planner: "planner-2", verifier: null, coder: null } });
    addSession(store, "planner-1", "planner", taskA, folder);
    addSession(store, "planner-2", "planner", taskB, folder);
    sessions.register("planner-1", "working");
    sessions.register("planner-2", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");
    fs.writeFileSync(path.join(taskDir, "plan-v1-verify.md"), "# verify\n\n판정: PASS\n");

    // PLANNER는 클라우드 — 두 Stop 모두 즉시 block.
    let replyA: Reply | null = null;
    orchestrator.handleStop("planner-1", { session_id: "p1" }, (r) => (replyA = r), () => {});
    expect(replyA).toEqual({ action: "block", reason: instructionApproveAndTodo(1) });
    let replyB: Reply | null = null;
    orchestrator.handleStop("planner-2", { session_id: "p2" }, (r) => (replyB = r), () => {});
    expect(replyB).toEqual({ action: "block", reason: instructionApproveAndTodo(1) });

    env.cleanup();
  });
});

describe("T4 — 프로젝트별 코딩 잠금 (S-4)", () => {
  // 두 작업·두 CODER 세션 준비 — plan-v1 TODO_READY + todo-v1 PASS (c6 → 구현 지시 block).
  function twoCoderEnv(opts: Parameters<typeof setup>[0] = {}) {
    const env = setup(opts);
    const { store, sessions, taskDir, folder } = env;
    const taskA = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-1" } });
    const taskB = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-2" } });
    addSession(store, "coder-1", "coder", taskA, folder);
    addSession(store, "coder-2", "coder", taskB, folder);
    sessions.register("coder-1", "working");
    sessions.register("coder-2", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: TODO_READY\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [ ] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-verify.md"), "# verify\n\n판정: PASS\n");
    return { env, taskA, taskB };
  }

  it("A c6 → 잠금 A·전달, B c6 → 미전달·codingQueue 저장", () => {
    const { env, taskA, taskB } = twoCoderEnv();
    const { orchestrator, store, sessions } = env;

    let replyA: Reply | null = null;
    orchestrator.handleStop("coder-1", { session_id: "c1" }, (r) => (replyA = r), () => {});
    expect(replyA).toEqual({ action: "block", reason: instructionImplement(1) });
    expect(store.state.codingLocks["EWE"]?.task).toBe(taskA.id);

    let replyB: Reply | null = null;
    orchestrator.handleStop("coder-2", { session_id: "c2" }, (r) => (replyB = r), () => {});
    expect(replyB).toBeNull();
    expect(sessions.stateOf("coder-2")).toBe("parked");
    expect(store.state.codingQueue).toEqual([
      { task: taskB.id, sessionKey: "coder-2", text: instructionImplement(1), since: expect.any(Number) },
    ]);

    env.cleanup();
  });

  it("commitDone(A) → commitDone true·잠금 B·B에 block", () => {
    const { env, taskA, taskB } = twoCoderEnv({ gitInfo: () => ({ branch: "main" }) });
    const { orchestrator, store, sessions } = env;

    orchestrator.handleStop("coder-1", { session_id: "c1" }, () => {}, () => {}); // A → 잠금·전달
    let replyB: Reply | null = null;
    orchestrator.handleStop("coder-2", { session_id: "c2" }, (r) => (replyB = r), () => {}); // B → 대기

    const r = orchestrator.commitDone(taskA.id);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(taskA.commitDoneT).toBe(1);
    expect(store.state.codingLocks["EWE"]?.task).toBe(taskB.id);
    expect(replyB).toEqual({ action: "block", reason: instructionImplement(1) });
    expect(sessions.stateOf("coder-2")).toBe("working");

    env.cleanup();
  });

  it("git 아님 CODER DONE Stop → 잠금 해제, BLOCKED Stop → 유지", () => {
    const env = setup(); // gitInfo 기본 null (git 아님)
    const { orchestrator, store, sessions, taskDir, folder } = env;

    const taskA = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-1" } });
    addSession(store, "coder-1", "coder", taskA, folder);
    sessions.register("coder-1", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: TODO_READY\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [ ] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-verify.md"), "# verify\n\n판정: PASS\n");

    orchestrator.handleStop("coder-1", { session_id: "c1" }, () => {}, () => {}); // c6 → 잠금
    expect(store.state.codingLocks["EWE"]?.task).toBe(taskA.id);

    // DONE Stop → allow + 잠금 해제.
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: DONE\n");
    let reply: Reply | null = null;
    orchestrator.handleStop("coder-1", { session_id: "c1" }, (r) => (reply = r), () => {});
    expect(reply).toEqual({ action: "allow" });
    expect(store.state.codingLocks["EWE"]).toBeUndefined();

    // BLOCKED — 새 작업 A2가 잠금, BLOCKED Stop → 유지.
    const taskA2 = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-3" } });
    addSession(store, "coder-3", "coder", taskA2, folder);
    sessions.register("coder-3", "working");
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: TODO_READY\n");
    orchestrator.handleStop("coder-3", { session_id: "c3" }, () => {}, () => {}); // c6 → 잠금 A2
    expect(store.state.codingLocks["EWE"]?.task).toBe(taskA2.id);
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: BLOCKED\n");
    orchestrator.handleStop("coder-3", { session_id: "c3" }, () => {}, () => {}); // c8 → allow
    expect(store.state.codingLocks["EWE"]?.task).toBe(taskA2.id);

    env.cleanup();
  });

  it("closeTask(A) → B에 전달", () => {
    const { env, taskA, taskB } = twoCoderEnv({ gitInfo: () => ({ branch: "main" }) });
    const { orchestrator, store, sessions } = env;

    orchestrator.handleStop("coder-1", { session_id: "c1" }, () => {}, () => {}); // A → 잠금·전달
    let replyB: Reply | null = null;
    orchestrator.handleStop("coder-2", { session_id: "c2" }, (r) => (replyB = r), () => {}); // B → 대기

    const r = orchestrator.closeTask(taskA.id);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(store.state.tasks[taskA.id]).toBeUndefined();
    expect(store.state.codingLocks["EWE"]?.task).toBe(taskB.id);
    expect(replyB).toEqual({ action: "block", reason: instructionImplement(1) });
    expect(sessions.stateOf("coder-2")).toBe("working");

    env.cleanup();
  });

  it("재시작 — 잠금·대기 유지, 해제 시 B detached → undelivered", () => {
    const env = setup({ gitInfo: () => ({ branch: "main" }) });
    const { orchestrator, store, sessions, taskDir, folder } = env;

    const taskA = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-1" } });
    const taskB = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-2" } });
    addSession(store, "coder-1", "coder", taskA, folder);
    addSession(store, "coder-2", "coder", taskB, folder);
    sessions.register("coder-1", "working");
    sessions.register("coder-2", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: TODO_READY\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [ ] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-verify.md"), "# verify\n\n판정: PASS\n");

    orchestrator.handleStop("coder-1", { session_id: "c1" }, () => {}, () => {}); // A → 잠금
    orchestrator.handleStop("coder-2", { session_id: "c2" }, () => {}, () => {}); // B → 대기
    expect(store.state.codingLocks["EWE"]?.task).toBe(taskA.id);
    expect(store.state.codingQueue.map((w) => w.task)).toEqual([taskB.id]);

    // 재시작 — 같은 store로 새 Orchestrator.
    const sessions2 = new Sessions(store, 3300, { setTimer: () => ({} as Timer), clearTimer: () => {} });
    const orchestrator2 = new Orchestrator({
      config: env.config,
      store,
      sessions: sessions2,
      launch: () => {
        throw new Error("unused");
      },
      aismRoot: env.root,
      toast: () => {},
      gitInfo: () => ({ branch: "main" }),
    });
    // 잠금·대기 유지.
    expect(store.state.codingLocks["EWE"]?.task).toBe(taskA.id);
    expect(store.state.codingQueue.map((w) => w.task)).toEqual([taskB.id]);

    // 해제 — B 대상이 detached(새 sessions에 없음) → undelivered.
    const r = orchestrator2.commitDone(taskA.id);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(store.state.codingLocks["EWE"]?.task).toBe(taskB.id);
    expect(taskB.undelivered).toEqual([{ role: "coder", text: instructionImplement(1) }]);

    env.cleanup();
  });

  it("commitDone — 404·409(git 아님)·409(no todo)·중복 200", () => {
    const env = setup(); // git 아님
    const { orchestrator, store } = env;
    const taskA = seedTask(store);
    expect(orchestrator.commitDone("nope")).toEqual({ ok: false, status: 404, error: "unknown task" });
    expect(orchestrator.commitDone(taskA.id)).toEqual({ ok: false, status: 409, error: "not a git project" });

    // git이지만 todo 없음(folder null) → 409 no todo, commitDoneT는 그대로 null.
    const env2 = setup({ gitInfo: () => ({ branch: "main" }) });
    const taskB = seedTask(env2.store);
    expect(env2.orchestrator.commitDone(taskB.id)).toEqual({ ok: false, status: 409, error: "no todo" });
    expect(taskB.commitDoneT).toBeNull();

    // git + todo 있음 → 200·commitDoneT = 최신 todo 번호(1), 중복 호출도 200.
    const env3 = setup({ gitInfo: () => ({ branch: "main" }) });
    const { store: store3, taskDir: taskDir3, folder: folder3 } = env3;
    const taskC = seedTask(store3, { folder: folder3 });
    fs.mkdirSync(taskDir3, { recursive: true });
    fs.writeFileSync(path.join(taskDir3, "todo-v1.md"), "- [ ] T1\n");
    expect(env3.orchestrator.commitDone(taskC.id)).toEqual({ ok: true, status: 200 });
    expect(taskC.commitDoneT).toBe(1);
    expect(env3.orchestrator.commitDone(taskC.id)).toEqual({ ok: true, status: 200 }); // 중복

    env.cleanup();
    env2.cleanup();
    env3.cleanup();
  });

  it("잠금 받은 B가 로컬 사용 중이면 로컬 대기·잠금은 B", () => {
    const { env, taskA, taskB } = twoCoderEnv({
      endpoints: { cloud: {}, local: { ANTHROPIC_BASE_URL: "http://x" } },
      gitInfo: () => ({ branch: "main" }),
    });
    const { orchestrator, store } = env;

    orchestrator.handleStop("coder-1", { session_id: "c1" }, () => {}, () => {}); // A → 잠금 + 로컬 사용 중
    expect(internal(orchestrator).localBusy["local"]).toBe("coder-1");
    let replyB: Reply | null = null;
    orchestrator.handleStop("coder-2", { session_id: "c2" }, (r) => (replyB = r), () => {}); // B → codingQueue

    const r = orchestrator.commitDone(taskA.id);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(store.state.codingLocks["EWE"]?.task).toBe(taskB.id); // 잠금은 B
    expect(replyB).toBeNull(); // 로컬 사용 중 → 미전달
    const q = internal(orchestrator).localQueue["local"] ?? [];
    expect(q.filter((w) => w.taskId === taskB.id)).toHaveLength(1);
    expect(q.find((w) => w.taskId === taskB.id)?.text).toBe(instructionImplement(1));

    env.cleanup();
  });
});

describe("T5 — relaunch 첫 지시 규칙 (S-4)", () => {
  const localEndpoints = { cloud: {}, local: { ANTHROPIC_BASE_URL: "http://x" } };

  // taskA CODER 세션 + TODO_READY·todo PASS 준비 (c6 → 구현 지시).
  function coderEnv(opts: Parameters<typeof setup>[0] = {}) {
    const env = setup(opts);
    const { store, sessions, taskDir, folder } = env;
    const taskA = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-1" } });
    addSession(store, "coder-1", "coder", taskA, folder);
    store.state.sessions["coder-1"].sessionIds = ["c1"];
    store.state.sessions["coder-1"].activeSessionId = "c1";
    sessions.register("coder-1", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: TODO_READY\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [ ] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-verify.md"), "# verify\n\n판정: PASS\n");
    return { env, taskA };
  }

  it("재시작 후 잠금 가진 A CODER relaunch(resume) → 첫 지시 instructionImplement(T)", () => {
    const { env, taskA } = coderEnv({ gitInfo: () => ({ branch: "main" }) });
    const { store } = env;

    env.orchestrator.handleStop("coder-1", { session_id: "c1" }, () => {}, () => {}); // c6 → 잠금·기록
    expect(store.state.codingLocks["EWE"]?.task).toBe(taskA.id);
    expect(taskA.record.instructed).toContain("impl-v1");

    // 재시작 — 같은 store로 새 Orchestrator.
    const sessions2 = new Sessions(store, 3300, { setTimer: () => ({} as Timer), clearTimer: () => {} });
    const launchCalls: LaunchOptions[] = [];
    const orchestrator2 = new Orchestrator({
      config: env.config,
      store,
      sessions: sessions2,
      launch: (opts) => {
        launchCalls.push(opts);
        const sessionKey = `coder-fake-${launchCalls.length}`;
        return { sessionKey, dir: "/fake" };
      },
      aismRoot: env.root,
      toast: () => {},
      gitInfo: () => ({ branch: "main" }),
    });

    const result = orchestrator2.relaunch(taskA.id, "coder", "resume");
    expect(result).toEqual({ ok: true, status: 200 });
    const last = launchCalls.at(-1);
    expect(last?.firstInstruction).toBe(instructionImplement(1));
    expect(last?.resumeSessionId).toBe("c1");
    expect(last?.task).toBe(taskA.id);
    expect(taskA.assigned.coder).not.toBe("coder-1");
    expect(sessions2.stateOf(taskA.assigned.coder!)).toBe("working");

    env.cleanup();
  });

  it("undelivered 우선", () => {
    const { env, taskA } = coderEnv({ gitInfo: () => ({ branch: "main" }) });
    const { launchCalls } = env;

    env.orchestrator.handleStop("coder-1", { session_id: "c1" }, () => {}, () => {}); // c6 → 잠금·기록
    taskA.undelivered.push({ role: "coder", text: "custom instruction" });

    const result = env.orchestrator.relaunch(taskA.id, "coder", "new");
    expect(result).toEqual({ ok: true, status: 200 });
    expect(launchCalls.at(-1)?.firstInstruction).toBe("custom instruction");
    expect(taskA.undelivered).toEqual([]);

    env.cleanup();
  });

  it("잠금 없음·impl-v<T> 미기록·IN_PROGRESS → 첫 지시 없음·즉시 launch", () => {
    const env = setup();
    const { store, sessions, taskDir, folder, launchCalls } = env;

    const taskA = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-1" } });
    addSession(store, "coder-1", "coder", taskA, folder);
    sessions.register("coder-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_PROGRESS\n");

    const before = launchCalls.length;
    const result = env.orchestrator.relaunch(taskA.id, "coder", "new");
    expect(result).toEqual({ ok: true, status: 200 });
    expect(launchCalls).toHaveLength(before + 1);
    expect(launchCalls.at(-1)?.firstInstruction).toBeUndefined();
    expect(taskA.assigned.coder).not.toBe("coder-1");

    env.cleanup();
  });

  it("로컬 사용 중 지시 있는 relaunch → queued → 사용 중 세션 Stop → launch(첫 지시·resumeSessionId)·assign", () => {
    const { env, taskA } = coderEnv({ endpoints: localEndpoints, gitInfo: () => ({ branch: "main" }) });
    const { launchCalls } = env;

    env.orchestrator.handleStop("coder-1", { session_id: "c1" }, () => {}, () => {}); // c6 → 잠금 + 로컬 사용 중
    expect(internal(env.orchestrator).localBusy["local"]).toBe("coder-1");

    const before = launchCalls.length;
    const result = env.orchestrator.relaunch(taskA.id, "coder", "resume");
    expect(result).toEqual({ ok: true, status: 200, queued: true });
    expect(launchCalls).toHaveLength(before); // launch 미호출
    expect(taskA.assigned.coder).toBe("coder-1"); // assign 불변

    // 사용 중 세션 Stop → launch(첫 지시·resumeSessionId)·assign.
    env.orchestrator.handleStop("coder-1", { session_id: "c1" }, () => {}, () => {});
    const last = launchCalls.at(-1);
    expect(last?.firstInstruction).toBe(instructionImplement(1));
    expect(last?.resumeSessionId).toBe("c1");
    expect(last?.task).toBe(taskA.id);
    expect(taskA.assigned.coder).not.toBe("coder-1");

    env.cleanup();
  });

  it("대기 중 다시 relaunch → 기존 항목 text가 첫 지시·기존 항목 삭제(사용 중이면 새 항목 하나)", () => {
    const env = setup({ endpoints: localEndpoints, gitInfo: () => ({ branch: "main" }) });
    const { store, sessions, taskDir, folder, launchCalls } = env;

    const taskA = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-1" } });
    const taskB = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-2" } });
    addSession(store, "coder-1", "coder", taskA, folder);
    addSession(store, "coder-2", "coder", taskB, folder);
    sessions.register("coder-1", "working");
    sessions.register("coder-2", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: TODO_READY\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [ ] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-verify.md"), "# verify\n\n판정: PASS\n");

    env.orchestrator.handleStop("coder-1", { session_id: "c1" }, () => {}, () => {}); // A → 잠금 + 로컬 사용 중
    taskB.undelivered.push({ role: "coder", text: "T1" });

    const r1 = env.orchestrator.relaunch(taskB.id, "coder", "new");
    expect(r1).toEqual({ ok: true, status: 200, queued: true });

    // 다시 relaunch → 기존 항목 text가 첫 지시·기존 항목 삭제 → 새 항목 하나.
    const r2 = env.orchestrator.relaunch(taskB.id, "coder", "new");
    expect(r2).toEqual({ ok: true, status: 200, queued: true });
    const entries = (internal(env.orchestrator).localQueue["local"] ?? []).filter((w) => w.taskId === taskB.id);
    expect(entries).toHaveLength(1);
    expect(entries[0].text).toBe("T1");

    // 사용 중 세션 Stop → launch.
    env.orchestrator.handleStop("coder-1", { session_id: "c1" }, () => {}, () => {});
    const last = launchCalls.at(-1);
    expect(last?.firstInstruction).toBe("T1");
    expect(last?.task).toBe(taskB.id);

    env.cleanup();
  });

  it("block 대기 항목 역할도 같음 — text가 첫 지시·항목 삭제", () => {
    const env = setup({ endpoints: localEndpoints, gitInfo: () => ({ branch: "main" }) });
    const { store, sessions, taskDir, folder } = env;

    const taskA = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-1" } });
    const taskB = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-2" } });
    addSession(store, "coder-1", "coder", taskA, folder);
    addSession(store, "coder-2", "coder", taskB, folder);
    sessions.register("coder-1", "working");
    sessions.register("coder-2", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: TODO_READY\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [ ] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-verify.md"), "# verify\n\n판정: PASS\n");

    env.orchestrator.handleStop("coder-1", { session_id: "c1" }, () => {}, () => {}); // A → 잠금 + 로컬 사용 중
    env.orchestrator.handleStop("coder-2", { session_id: "c2" }, () => {}, () => {}); // B → codingQueue
    expect(store.state.codingQueue.map((w) => w.task)).toEqual([taskB.id]);

    // commitDone(A) → B 잠금 → 로컬 사용 중 → B block이 로컬 대기.
    env.orchestrator.commitDone(taskA.id);
    const blockEntries = (internal(env.orchestrator).localQueue["local"] ?? []).filter(
      (w) => w.taskId === taskB.id && w.kind === "block",
    );
    expect(blockEntries).toHaveLength(1);

    // B 대상 idle(파킹 타임아웃 등) → relaunch 허용. block 대기 항목 text가 첫 지시·항목 삭제.
    sessions.register("coder-2", "idle");
    const r = env.orchestrator.relaunch(taskB.id, "coder", "new");
    expect(r).toEqual({ ok: true, status: 200, queued: true });
    const entries = (internal(env.orchestrator).localQueue["local"] ?? []).filter((w) => w.taskId === taskB.id);
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe("launch");
    expect(entries[0].text).toBe(instructionImplement(1));

    env.cleanup();
  });
});

describe("T6 — 표시 queued·queue·commit-done (S-4)", () => {
  const localEndpoints = { cloud: {}, local: { ANTHROPIC_BASE_URL: "http://x" } };

  it("대기 역할 assignedDisplay = queued(배정 없는 대기 launch 포함), queue.reason local/coding", () => {
    const env = setup({ endpoints: localEndpoints, gitInfo: () => ({ branch: "main" }) });
    const { store, sessions, taskDir, folder } = env;

    const taskA = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-1" } });
    const taskB = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-2" } });
    addSession(store, "coder-1", "coder", taskA, folder);
    addSession(store, "coder-2", "coder", taskB, folder);
    sessions.register("coder-1", "working");
    sessions.register("coder-2", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: TODO_READY\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [ ] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-verify.md"), "# verify\n\n판정: PASS\n");

    env.orchestrator.handleStop("coder-1", { session_id: "c1" }, () => {}, () => {}); // A → 잠금 + 로컬 사용 중
    env.orchestrator.handleStop("coder-2", { session_id: "c2" }, () => {}, () => {}); // B → codingQueue

    const stB = env.orchestrator.getState(taskB.id);
    expect(stB.assignedDisplay.coder).toBe("queued");
    expect(stB.queue).toEqual({ role: "coder", reason: "coding" });

    // 배정 없는 대기 launch — verify 삭제 후 taskC PLANNER Stop → CODER launch 지시 → 로컬 사용 중 → 대기.
    fs.rmSync(path.join(taskDir, "todo-v1-verify.md"));
    const taskC = seedTask(store, { folder, assigned: { planner: "planner-1", verifier: null, coder: null } });
    addSession(store, "planner-1", "planner", taskC, folder);
    sessions.register("planner-1", "working");
    env.orchestrator.handleStop("planner-1", { session_id: "p1" }, () => {}, () => {});

    const stC = env.orchestrator.getState(taskC.id);
    expect(stC.assignedDisplay.coder).toBe("queued");
    expect(stC.queue).toEqual({ role: "coder", reason: "local" });

    env.cleanup();
  });

  it("commitDone 후 done.commit === 'done'·CODER 배지 your-turn 아님", () => {
    const env = setup({ gitInfo: () => ({ branch: "main" }) });
    const { store, sessions, taskDir, folder } = env;

    const task = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-1" } });
    addSession(store, "coder-1", "coder", task, folder);
    sessions.register("coder-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: DONE\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [x] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-verify.md"), "# verify\n\n판정: PASS\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-checklist.md"), "- [ ] 확인\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-commit.md"), "# todo-v1 커밋 계획\n## 커밋 1\n- 메시지: m\n");

    // 이전 — done.commit planned·CODER your-turn.
    expect(env.orchestrator.pendingAction(task)).toEqual({ kind: "done", t: 1, commit: "planned" });
    expect(env.orchestrator.getState(task.id).assignedDisplay.coder).toBe("your-turn");

    // 이후 — done.commit done·CODER your-turn 아님.
    const r = env.orchestrator.commitDone(task.id);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(env.orchestrator.pendingAction(task)).toEqual({ kind: "done", t: 1, commit: "done" });
    expect(env.orchestrator.getState(task.id).assignedDisplay.coder).toBe("idle");

    env.cleanup();
  });
});

describe("P6 — idle 역할 resume-launch (ADR 0026)", () => {
  // task + 세션(플래너·버리파이어·코더) 설정 도우미. 상태·activeSessionId 옵션.
  function envWithSessions(opts: {
    plannerState?: string;
    verifierState?: string;
    coderState?: string;
    verifierActive?: string | null;
    coderActive?: string | null;
  } = {}) {
    const env = setup();
    const { store, sessions, taskDir, folder } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: "coder-1" },
    });
    store.state.sessions["planner-1"] = { role: "planner", project: "EWE", folder, launchedAt: 0, sessionIds: ["p1"], activeSessionId: "p1", switchedOnce: false, task: task.id };
    store.state.sessions["verifier-1"] = { role: "verifier", project: "EWE", folder, launchedAt: 0, sessionIds: ["v1"], activeSessionId: opts.verifierActive !== undefined ? opts.verifierActive : "v1", switchedOnce: false, task: task.id };
    store.state.sessions["coder-1"] = { role: "coder", project: "EWE", folder, launchedAt: 0, sessionIds: ["c1"], activeSessionId: opts.coderActive !== undefined ? opts.coderActive : "c1", switchedOnce: false, task: task.id };
    sessions.register("planner-1", opts.plannerState ?? "working");
    sessions.register("verifier-1", opts.verifierState ?? "working");
    sessions.register("coder-1", opts.coderState ?? "working");
    fs.mkdirSync(taskDir, { recursive: true });
    return { env, task };
  }

  it("(a) VERIFIER parked(행 8 hold 후) 상태에서 PLANNER Stop(IN_REVIEW·verify 없음) → VERIFIER에 block", () => {
    const { env, task } = envWithSessions();
    const { orchestrator, store, sessions, taskDir } = env;

    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");
    fs.writeFileSync(path.join(taskDir, "plan-v1-verify.md"), "# verify\n\n판정: PASS\n");

    // 1) VERIFIER Stop → 행 8 (PASS) → hold → parked.
    let replyV: Reply | null = null;
    orchestrator.handleStop("verifier-1", { session_id: "v1" }, (r) => (replyV = r), () => {});
    expect(sessions.stateOf("verifier-1")).toBe("parked");

    // 2) verify 파일 삭제 → PLANNER Stop → 행 3 (IN_REVIEW·verify 없음) → VERIFIER(parked)에 block.
    fs.rmSync(path.join(taskDir, "plan-v1-verify.md"));
    orchestrator.handleStop("planner-1", { session_id: "p1" }, () => {}, () => {});
    expect(sessions.stateOf("verifier-1")).toBe("working"); // block → working
    expect(replyV).toEqual({ action: "block", reason: instructionVerifyPlan(1) });

    env.cleanup();
  });

  it("(b) VERIFIER idle + activeSessionId 있음 → resume-launch(resumeSessionId) + notify resume-launch-verifier", () => {
    const { env, task } = envWithSessions({ verifierState: "idle" });
    const { orchestrator, store, taskDir, launchCalls } = env;

    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");
    // verify 파일 없음.

    // PLANNER Stop → 행 3 → VERIFIER(idle)에 resume-launch.
    orchestrator.handleStop("planner-1", { session_id: "p1" }, () => {}, () => {});
    const launchCall = launchCalls.find((c) => c.role === "verifier");
    expect(launchCall).toBeDefined();
    expect(launchCall?.resumeSessionId).toBe("v1");
    const notifyEvents = store.readTaskEvents(task.id).filter((e) => e.type === "notify");
    expect(notifyEvents.some((e) => e.key === "resume-launch-verifier")).toBe(true);

    env.cleanup();
  });

  it("(c) VERIFIER idle + activeSessionId 없음 → task.undelivered에 추가", () => {
    const { env, task } = envWithSessions({ verifierState: "idle", verifierActive: null });
    const { orchestrator, taskDir } = env;

    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");

    // PLANNER Stop → 행 3 → VERIFIER(idle, activeSessionId null)에 resume-launch → undelivered.
    orchestrator.handleStop("planner-1", { session_id: "p1" }, () => {}, () => {});
    expect(task.undelivered).toEqual([{ role: "verifier", text: instructionVerifyPlan(1) }]);

    env.cleanup();
  });

  it("(d) PLANNER idle + VERIFIER Stop(REVISE) → undelivered(planner)", () => {
    const { env, task } = envWithSessions({ plannerState: "idle" });
    const { orchestrator, taskDir } = env;

    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");
    fs.writeFileSync(path.join(taskDir, "plan-v1-verify.md"), "# verify\n\n판정: REVISE\n");

    // VERIFIER Stop → 행 6 (REVISE, N=1 < confirmFromVersion) → PLANNER(idle)에 undeliverable.
    orchestrator.handleStop("verifier-1", { session_id: "v1" }, () => {}, () => {});
    expect(task.undelivered).toEqual([{ role: "planner", text: instructionPlanRevise(1) }]);

    env.cleanup();
  });

  it("(e) CODER idle + TODO_READY(todo verify 없음) → CODER resume-launch(resumeSessionId)", () => {
    const { env } = envWithSessions({ coderState: "idle" });
    const { orchestrator, taskDir, launchCalls } = env;

    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: TODO_READY\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [ ] T1\n");
    // todo-v1-verify.md 없음.

    // PLANNER Stop → 행 5t (TODO_READY·todo verify 없음) → CODER(idle)에 resume-launch.
    orchestrator.handleStop("planner-1", { session_id: "p1" }, () => {}, () => {});
    const launchCall = launchCalls.find((c) => c.role === "coder");
    expect(launchCall).toBeDefined();
    expect(launchCall?.resumeSessionId).toBe("c1");

    env.cleanup();
  });
});

// P7·P8 — PLANNER 배지 (plan-v5). NEEDS_DECISION→decision·DRAFT→draft가 undelivered보다 우선.
describe("P7·P8 — PLANNER 배지 (plan-v5)", () => {
  const folder = "261111-alpha";

  it("(a) undelivered(verifier) + NEEDS_DECISION → decision 우선, PLANNER idle→your-turn·VERIFIER idle→idle", () => {
    const env = setup();
    const { orchestrator, store, sessions, taskDir } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
      undelivered: [{ role: "verifier", text: "지시 문장" }],
    });
    sessions.register("planner-1", "idle");
    sessions.register("verifier-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: NEEDS_DECISION\n");
    expect(orchestrator.pendingAction(task)).toEqual({ kind: "decision" }); // P7 — undelivered보다 우선
    const st = orchestrator.getState(task.id);
    expect(st.assignedDisplay.planner).toBe("your-turn"); // decision → PLANNER 대상, idle → your-turn
    expect(st.assignedDisplay.verifier).toBe("idle"); // decision은 PLANNER 대상 — VERIFIER는 idle
    env.cleanup();
  });

  it("(b) DRAFT + PLANNER idle → draft, PLANNER your-turn", () => {
    const env = setup();
    const { orchestrator, store, sessions, taskDir } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    sessions.register("planner-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: DRAFT\n");
    expect(orchestrator.pendingAction(task)).toEqual({ kind: "draft" }); // P8
    expect(orchestrator.getState(task.id).assignedDisplay.planner).toBe("your-turn"); // draft → PLANNER 대상
    env.cleanup();
  });

  it("(c) DRAFT + undelivered(verifier) → draft 우선", () => {
    const env = setup();
    const { orchestrator, store, taskDir } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
      undelivered: [{ role: "verifier", text: "지시 문장" }],
    });
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: DRAFT\n");
    expect(orchestrator.pendingAction(task)).toEqual({ kind: "draft" }); // P8 — undelivered보다 우선
    env.cleanup();
  });

  it("(d) folder null + undelivered → deliver (기존 동작)", () => {
    const env = setup();
    const { orchestrator, store } = env;
    const task = seedTask(store, {
      folder: null,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
      undelivered: [{ role: "verifier", text: "지시 문장" }],
    });
    expect(orchestrator.pendingAction(task)).toEqual({ kind: "deliver", role: "verifier", text: "지시 문장" });
    env.cleanup();
  });

  it("(e) IN_REVIEW + undelivered → deliver (기존 동작)", () => {
    const env = setup();
    const { orchestrator, store, taskDir } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
      undelivered: [{ role: "verifier", text: "지시 문장" }],
    });
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");
    expect(orchestrator.pendingAction(task)).toEqual({ kind: "deliver", role: "verifier", text: "지시 문장" });
    env.cleanup();
  });
});

describe("commitDoneT — todo 번호 단위 커밋 완료 (plan-v5 P5)", () => {
  it("todo-v1 커밋 완료 후 todo-v2 등장 → done.commit planned, 재 commitDone → 200·commitDoneT 2·잠금 해제", () => {
    const env = setup({ gitInfo: () => ({ branch: "main" }) });
    const { store, sessions, taskDir, folder } = env;

    const task = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-1" } });
    addSession(store, "coder-1", "coder", task, folder);
    sessions.register("coder-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: DONE\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1.md"), "- [x] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-verify.md"), "# verify\n\n판정: PASS\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-checklist.md"), "- [ ] 확인\n");
    fs.writeFileSync(path.join(taskDir, "todo-v1-commit.md"), "# todo-v1 커밋 계획\n## 커밋 1\n- 메시지: m\n");

    // todo-v1 커밋 완료 → commitDoneT 1, done.commit done.
    env.orchestrator.commitDone(task.id);
    expect(task.commitDoneT).toBe(1);
    expect(env.orchestrator.pendingAction(task)).toEqual({ kind: "done", t: 1, commit: "done" });

    // todo-v2·commit·checklist 등장 → 최신 todo 2, commitDoneT(1) ≠ 2 → done.commit planned.
    fs.writeFileSync(path.join(taskDir, "todo-v2.md"), "- [ ] T1\n");
    fs.writeFileSync(path.join(taskDir, "todo-v2-commit.md"), "# todo-v2 커밋 계획\n## 커밋 1\n- 메시지: m\n");
    fs.writeFileSync(path.join(taskDir, "todo-v2-checklist.md"), "- [ ] 확인\n");
    expect(env.orchestrator.pendingAction(task)).toEqual({ kind: "done", t: 2, commit: "planned" });

    // 재 commitDone → 200·commitDoneT 2·코딩 잠금 해제, done.commit done.
    store.state.codingLocks["EWE"] = { task: task.id, since: 0 };
    const r = env.orchestrator.commitDone(task.id);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(task.commitDoneT).toBe(2);
    expect(store.state.codingLocks["EWE"]).toBeUndefined();
    expect(env.orchestrator.pendingAction(task)).toEqual({ kind: "done", t: 2, commit: "done" });

    env.cleanup();
  });

  it("commitDoneT === 0인 작업 → Orchestrator 생성 시 최신 todo 번호로 변환·저장", () => {
    const env = setup({ gitInfo: () => ({ branch: "main" }) });
    const { store, taskDir, folder } = env;

    const task = seedTask(store, { folder, commitDoneT: 0 });
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "todo-v3.md"), "- [ ] T1\n");

    // 새 Orchestrator 생성 → constructor가 commitDoneT 0을 최신 todo 번호(3)로 변환·저장.
    const sessions2 = new Sessions(store, 3300, { setTimer: () => ({} as Timer), clearTimer: () => {} });
    const orchestrator2 = new Orchestrator({
      config: env.config,
      store,
      sessions: sessions2,
      launch: () => {
        throw new Error("unused");
      },
      aismRoot: env.root,
      toast: () => {},
      gitInfo: () => ({ branch: "main" }),
    });
    expect(task.commitDoneT).toBe(3);
    // 저장 확인 — 디스크에서 다시 읽으면 3.
    expect(store.load().tasks[task.id].commitDoneT).toBe(3);

    env.cleanup();
  });
});

describe("availableFolders (N2 — 기존 plan 폴더로 시작)", () => {
  it("plan-v1.md가 있는 폴더를 정렬해 반환하고, 바인딩된 폴더는 제외", () => {
    const env = setup();
    const { orchestrator, store, plansDir } = env;
    for (const name of ["261111-alpha", "261111-beta"]) {
      fs.mkdirSync(path.join(plansDir, name), { recursive: true });
      fs.writeFileSync(path.join(plansDir, name, "plan-v1.md"), "Status: DRAFT\n");
    }
    fs.mkdirSync(path.join(plansDir, "261111-gamma"), { recursive: true }); // plan-v1.md 없음
    expect(orchestrator.availableFolders("EWE")).toEqual({
      ok: true,
      status: 200,
      folders: ["261111-alpha", "261111-beta"],
    });

    // 다른 작업이 alpha를 바인딩 → 목록에서 제외.
    seedTask(store, { folder: "261111-alpha" });
    expect(orchestrator.availableFolders("EWE")).toEqual({ ok: true, status: 200, folders: ["261111-beta"] });
    env.cleanup();
  });

  it("알 수 없는 project → 404", () => {
    const env = setup();
    expect(env.orchestrator.availableFolders("nope")).toEqual({
      ok: false,
      status: 404,
      error: "unknown project",
    });
    env.cleanup();
  });
});

describe("newTask folder 지정 (N2 — 기존 plan 폴더로 시작)", () => {
  function makeFolder(env: ReturnType<typeof setup>, name: string): void {
    fs.mkdirSync(path.join(env.plansDir, name), { recursive: true });
    fs.writeFileSync(path.join(env.plansDir, name, "plan-v1.md"), "Status: DRAFT\n");
  }

  it("바로 바인딩 — task.folder·세션 working·bind 이벤트·launch 인자 folder", () => {
    const env = setup();
    const { orchestrator, store, sessions, launchCalls } = env;
    makeFolder(env, "261111-alpha");

    const r = orchestrator.newTask("EWE", "261111-alpha");
    expect(r.ok).toBe(true);
    expect(r.status).toBe(200);
    orchestrator.relaunch(r.taskId!, "planner", "new");
    const task = store.state.tasks[r.taskId!];
    expect(task.folder).toBe("261111-alpha");
    const key = task.assigned.planner!;
    expect(sessions.stateOf(key)).toBe("working");
    expect(store.state.sessions[key].folder).toBe("261111-alpha");
    const bindEvents = store.readTaskEvents(task.id).filter((e) => e.type === "bind");
    expect(bindEvents).toHaveLength(1);
    expect(bindEvents[0]).toMatchObject({ type: "bind", folder: "261111-alpha" });
    expect(bindEvents[0].sessionKey).toBeUndefined();
    expect(launchCalls.at(-1)?.folder).toBe("261111-alpha");
    env.cleanup();
  });

  it("다른 작업이 바인딩한 폴더 → 409 folder is bound", () => {
    const env = setup();
    const { orchestrator, store } = env;
    makeFolder(env, "261111-alpha");
    seedTask(store, { folder: "261111-alpha" });
    expect(orchestrator.newTask("EWE", "261111-alpha")).toEqual({
      ok: false,
      status: 409,
      error: "folder is bound",
    });
    env.cleanup();
  });

  it("plan-v1.md 없는 폴더 → 404 unknown folder", () => {
    const env = setup();
    fs.mkdirSync(path.join(env.plansDir, "261111-empty"), { recursive: true });
    expect(env.orchestrator.newTask("EWE", "261111-empty")).toEqual({
      ok: false,
      status: 404,
      error: "unknown folder",
    });
    env.cleanup();
  });

  it("잘못된 폴더명 → 400 invalid folder", () => {
    const env = setup();
    expect(env.orchestrator.newTask("EWE", "..")).toEqual({ ok: false, status: 400, error: "invalid folder" });
    expect(env.orchestrator.newTask("EWE", "a\\b")).toEqual({ ok: false, status: 400, error: "invalid folder" });
    env.cleanup();
  });

  it("미바인딩 작업이 있어도 folder 지정 시작은 200 (D10 검사 없음)", () => {
    const env = setup();
    const { orchestrator, store } = env;
    makeFolder(env, "261111-alpha");
    seedTask(store, {}); // folder null — 미바인딩 작업
    const r = orchestrator.newTask("EWE", "261111-alpha");
    expect(r.ok).toBe(true);
    expect(r.status).toBe(200);
    expect(store.state.tasks[r.taskId!].folder).toBe("261111-alpha");
    env.cleanup();
  });

  it("folder 없음 — D10 409 유지", () => {
    const env = setup();
    const { orchestrator, store } = env;
    seedTask(store, {}); // folder null
    expect(orchestrator.newTask("EWE")).toEqual({ ok: false, status: 409, error: "project has a new task" });
    env.cleanup();
  });
});

describe("setEndpoint (역할별 엔드포인트 선택)", () => {
  const localEndpoints = { cloud: {}, local: { ANTHROPIC_BASE_URL: "http://x" } };

  it("(a) 작업 없음 404, 설정에 없는 endpoint 400", () => {
    const env = setup({ endpoints: localEndpoints });
    const { orchestrator, store, folder } = env;
    expect(orchestrator.setEndpoint("t-none", "coder", "cloud")).toEqual({
      ok: false,
      status: 404,
      error: "unknown task",
    });
    const task = seedTask(store, { folder });
    expect(orchestrator.setEndpoint(task.id, "coder", "nope")).toEqual({
      ok: false,
      status: 400,
      error: "unknown endpoint",
    });
    env.cleanup();
  });

  it("(b) working·parked·idle·unbound 409, null·detached 200", () => {
    const env = setup({ endpoints: localEndpoints });
    const { orchestrator, store, sessions, folder } = env;
    const task = seedTask(store, { folder });

    // null — 배정 없음 → 200.
    expect(orchestrator.setEndpoint(task.id, "coder", "cloud")).toEqual({ ok: true, status: 200 });
    // detached — 세션 키는 있는데 상태 모름 → 200.
    task.assigned.coder = "coder-gone";
    expect(orchestrator.setEndpoint(task.id, "coder", "local")).toEqual({ ok: true, status: 200 });

    // working·parked·idle → 409.
    addSession(store, "coder-1", "coder", task, folder);
    sessions.register("coder-1", "working");
    task.assigned.coder = "coder-1";
    expect(orchestrator.setEndpoint(task.id, "coder", "cloud")).toEqual({
      ok: false,
      status: 409,
      error: "session is working",
    });
    sessions.register("coder-1", "parked");
    expect(orchestrator.setEndpoint(task.id, "coder", "cloud")).toEqual({
      ok: false,
      status: 409,
      error: "session is parked",
    });
    sessions.register("coder-1", "idle");
    expect(orchestrator.setEndpoint(task.id, "coder", "cloud")).toEqual({
      ok: false,
      status: 409,
      error: "session is idle",
    });

    // unbound — PLANNER folder null.
    const task2 = seedTask(store, {});
    addSession(store, "planner-1", "planner", task2, null);
    sessions.register("planner-1", "unbound");
    task2.assigned.planner = "planner-1";
    expect(orchestrator.setEndpoint(task2.id, "planner", "local")).toEqual({
      ok: false,
      status: 409,
      error: "session is unbound",
    });
    env.cleanup();
  });

  it("(c) 성공 — endpoint 이벤트 기록 안 함, getState().endpoints·endpointNames, 기본값과 같은 값도 저장", () => {
    const env = setup({ endpoints: localEndpoints });
    const { orchestrator, store, folder } = env;
    const task = seedTask(store, { folder });

    const r = orchestrator.setEndpoint(task.id, "coder", "cloud");
    expect(r).toEqual({ ok: true, status: 200 });
    expect(task.endpoints).toEqual({ coder: "cloud" });
    const ev = store.readTaskEvents(task.id).filter((e) => e.type === "endpoint");
    expect(ev).toHaveLength(0);

    const st = orchestrator.getState(task.id);
    expect(st.endpoints).toEqual({ planner: "cloud", verifier: "local", coder: "cloud" });
    expect(st.endpointNames).toEqual(["cloud", "local"]);

    // 기본값과 같은 값도 명시 선택으로 저장.
    expect(orchestrator.setEndpoint(task.id, "verifier", "local")).toEqual({ ok: true, status: 200 });
    expect(task.endpoints).toEqual({ coder: "cloud", verifier: "local" });
    env.cleanup();
  });

  it("(d) 자동 launch·relaunch(new)·relaunch(resume)가 선택 엔드포인트를 받음 (가짜 launch 인자)", () => {
    const env = setup({ endpoints: localEndpoints });
    const { orchestrator, store, sessions, taskDir, folder, launchCalls } = env;
    const task = seedTask(store, { folder, assigned: { planner: "planner-1", verifier: null, coder: null } });
    addSession(store, "planner-1", "planner", task, folder);
    sessions.register("planner-1", "working");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n"); // verify 없음 → VERIFIER launch
    task.endpoints = { verifier: "cloud" };

    // 자동 launch — PLANNER Stop → VERIFIER launch(지시)가 선택 엔드포인트로.
    orchestrator.handleStop("planner-1", { session_id: "p1" }, () => {}, () => {});
    expect(task.assigned.verifier).toBeTruthy();
    expect(launchCalls.at(-1)?.endpoint).toBe("cloud");
    const kAuto = task.assigned.verifier!;
    expect(store.readTaskEvents(task.id).filter((e) => e.type === "launch" && e.sessionKey === kAuto).at(-1)).toMatchObject({ endpoint: "cloud" });

    // relaunch(new) — working 허용, 선택 엔드포인트로.
    const r1 = orchestrator.relaunch(task.id, "verifier", "new");
    expect(r1).toEqual({ ok: true, status: 200 });
    expect(launchCalls.at(-1)?.endpoint).toBe("cloud");
    const kNew = task.assigned.verifier!;
    expect(store.readTaskEvents(task.id).filter((e) => e.type === "launch" && e.sessionKey === kNew).at(-1)).toMatchObject({ endpoint: "cloud" });

    // relaunch(resume) — 새 세션의 activeSessionId로 이어서, 선택 엔드포인트로.
    const key2 = kNew;
    store.state.sessions[key2].activeSessionId = "v-resume";
    const r2 = orchestrator.relaunch(task.id, "verifier", "resume");
    expect(r2).toEqual({ ok: true, status: 200 });
    expect(launchCalls.at(-1)?.endpoint).toBe("cloud");
    expect(launchCalls.at(-1)?.resumeSessionId).toBe("v-resume");
    const kResume = task.assigned.verifier!;
    expect(store.readTaskEvents(task.id).filter((e) => e.type === "launch" && e.sessionKey === kResume).at(-1)).toMatchObject({ endpoint: "cloud" });
    env.cleanup();
  });

  it("(e) CODER를 cloud로 바꾸면 로컬 사용 중이어도 launch가 대기 없이 실행", () => {
    const env = setup({ endpoints: localEndpoints });
    const { orchestrator, store, sessions, folder, launchCalls } = env;
    const taskA = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-1" } });
    addSession(store, "coder-1", "coder", taskA, folder);
    sessions.register("coder-1", "working");
    internal(env.orchestrator).localBusy["local"] = "coder-1";

    const taskB = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: null } });
    expect(orchestrator.setEndpoint(taskB.id, "coder", "cloud")).toEqual({ ok: true, status: 200 });
    taskB.undelivered.push({ role: "coder", text: "지시" });
    const before = launchCalls.length;
    const r = orchestrator.relaunch(taskB.id, "coder", "new");
    expect(r).toEqual({ ok: true, status: 200 }); // queued 아님
    expect(launchCalls).toHaveLength(before + 1);
    expect(launchCalls.at(-1)?.endpoint).toBe("cloud");
    env.cleanup();
  });

  it("(f) 다른 작업에서 VERIFIER를 local로 바꾸면 같은 local 대기열을 공유해 queued", () => {
    const env = setup({ endpoints: localEndpoints });
    const { orchestrator, store, sessions, folder } = env;
    const taskA = seedTask(store, { folder, assigned: { planner: null, verifier: "verifier-1", coder: null } });
    addSession(store, "verifier-1", "verifier", taskA, folder);
    sessions.register("verifier-1", "working");
    internal(env.orchestrator).localBusy["local"] = "verifier-1";

    const taskB = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: null } });
    expect(orchestrator.setEndpoint(taskB.id, "verifier", "local")).toEqual({ ok: true, status: 200 });
    taskB.undelivered.push({ role: "verifier", text: "지시" });
    const r = orchestrator.relaunch(taskB.id, "verifier", "new");
    expect(r).toEqual({ ok: true, status: 200, queued: true });
    const q = internal(env.orchestrator).localQueue["local"] ?? [];
    expect(q.filter((w) => w.taskId === taskB.id)).toHaveLength(1);
    env.cleanup();
  });

  it("(g) queued launch 항목이 있는 역할을 cloud로 바꾸면 즉시 launch되고 대기열에서 사라짐", () => {
    const env = setup({ endpoints: localEndpoints });
    const { orchestrator, store, sessions, folder, launchCalls } = env;
    const taskA = seedTask(store, { folder, assigned: { planner: null, verifier: "verifier-1", coder: null } });
    addSession(store, "verifier-1", "verifier", taskA, folder);
    sessions.register("verifier-1", "working");
    internal(env.orchestrator).localBusy["local"] = "verifier-1";

    const taskB = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: null } });
    taskB.undelivered.push({ role: "verifier", text: "지시" });
    expect(orchestrator.relaunch(taskB.id, "verifier", "new")).toEqual({ ok: true, status: 200, queued: true });
    const q = internal(env.orchestrator).localQueue["local"] ?? [];
    expect(q.filter((w) => w.taskId === taskB.id)).toHaveLength(1);

    // M1 — broadcast 시점: setEndpoint 호출 전 캡처 클라이언트 등록, 호출 후 마지막 상태에 재전달 결과 반영.
    function fakeClient(onWrite?: (raw: string) => void) {
      return { write: (raw: string) => onWrite?.(raw), close: () => {} };
    }
    const states: unknown[] = [];
    orchestrator.getHub().add(fakeClient((s) => states.push(s)), taskB.id);

    const before = launchCalls.length;
    expect(orchestrator.setEndpoint(taskB.id, "verifier", "cloud")).toEqual({ ok: true, status: 200 });
    expect(launchCalls).toHaveLength(before + 1);
    expect(launchCalls.at(-1)?.endpoint).toBe("cloud");
    expect(launchCalls.at(-1)?.firstInstruction).toBe("지시");
    expect((internal(env.orchestrator).localQueue["local"] ?? []).filter((w) => w.taskId === taskB.id)).toHaveLength(0);
    // ① getState — 그 역할 표시가 queued 아님.
    expect(orchestrator.getState(taskB.id).assignedDisplay.verifier).not.toBe("queued");
    // ② 마지막 broadcast 상태에서도 queued 아님 (broadcast가 재전달 이후).
    expect(states.length).toBeGreaterThan(0);
    const lastState = JSON.parse(String(states[states.length - 1]).split("data: ")[1]) as { assignedDisplay: Record<string, unknown> };
    expect(lastState.assignedDisplay.verifier).not.toBe("queued");
    env.cleanup();
  });

  it("(h) 상태에 설정에 없는 이름이 남아 있으면 기본값으로 launch", () => {
    const env = setup({ endpoints: localEndpoints });
    const { orchestrator, store, sessions, folder, launchCalls } = env;
    const task = seedTask(store, { folder, assigned: { planner: null, verifier: null, coder: "coder-1" } });
    addSession(store, "coder-1", "coder", task, folder);
    sessions.register("coder-1", "detached");
    task.endpoints = { coder: "gone" }; // 설정에 없는 이름

    const before = launchCalls.length;
    const r = orchestrator.relaunch(task.id, "coder", "new");
    expect(r).toEqual({ ok: true, status: 200 });
    expect(launchCalls).toHaveLength(before + 1);
    expect(launchCalls.at(-1)?.endpoint).toBe("local"); // 역할 기본값
    expect(orchestrator.getState(task.id).endpoints?.coder).toBe("local");
    env.cleanup();
  });

  it("(i) newTask의 PLANNER launch 이벤트에 endpoint 필드(설정 기본값 cloud) 기록", () => {
    const env = setup({ endpoints: localEndpoints });
    const { orchestrator, store } = env;
    const r0 = orchestrator.newTask("EWE");
    expect(r0.ok).toBe(true);
    orchestrator.relaunch(r0.taskId!, "planner", "new");
    const ev = store.readTaskEvents(r0.taskId!).filter((e) => e.type === "launch");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ role: "planner", endpoint: "cloud" });
    env.cleanup();
  });
});

describe("splitHandoff (G1 수동 넘김 분류)", () => {
  const SENDER = "planner-1";

  it("notify·record → immediate", () => {
    const actions: Action[] = [
      { kind: "notify", key: "n1", level: "info", message: "m" },
      { kind: "record", notified: ["x"] },
    ];
    const { immediate, held } = splitHandoff(actions, SENDER);
    expect(immediate).toEqual(actions);
    expect(held).toEqual([]);
  });

  it("launch·resume-launch·undeliverable → held", () => {
    const actions: Action[] = [
      { kind: "launch", role: "verifier", instruction: "검증해" },
      { kind: "resume-launch", role: "coder", instruction: "이어서 구현해" },
      { kind: "undeliverable", role: "coder", text: "지시" },
    ];
    const { immediate, held } = splitHandoff(actions, SENDER);
    expect(immediate).toEqual([]);
    expect(held).toEqual(actions);
  });

  it("다른 세션 대상 reply(allow·block) → held", () => {
    const actions: Action[] = [
      { kind: "reply", sessionKey: "verifier-1", reply: { action: "allow" } },
      { kind: "reply", sessionKey: "coder-1", reply: { action: "block", reason: "r" } },
    ];
    const { immediate, held } = splitHandoff(actions, SENDER);
    expect(immediate).toEqual([]);
    expect(held).toEqual(actions);
  });

  it("자기 자신 대상 reply+block → held", () => {
    const actions: Action[] = [{ kind: "reply", sessionKey: SENDER, reply: { action: "block", reason: "r" } }];
    const { immediate, held } = splitHandoff(actions, SENDER);
    expect(immediate).toEqual([]);
    expect(held).toEqual(actions);
  });

  it("hold·자기 자신 대상 reply+allow → 버림", () => {
    const actions: Action[] = [
      { kind: "hold", sessionKey: SENDER },
      { kind: "reply", sessionKey: SENDER, reply: { action: "allow" } },
    ];
    const { immediate, held } = splitHandoff(actions, SENDER);
    expect(immediate).toEqual([]);
    expect(held).toEqual([]);
  });

  it("혼합 — 각 항목이 해당하는 통으로", () => {
    const actions: Action[] = [
      { kind: "notify", key: "n1", level: "info", message: "m" },
      { kind: "launch", role: "verifier" },
      { kind: "reply", sessionKey: "verifier-1", reply: { action: "block", reason: "r" } },
      { kind: "hold", sessionKey: SENDER },
      { kind: "reply", sessionKey: SENDER, reply: { action: "allow" } },
      { kind: "record", instructed: ["i"] },
    ];
    const { immediate, held } = splitHandoff(actions, SENDER);
    expect(immediate).toEqual([
      { kind: "notify", key: "n1", level: "info", message: "m" },
      { kind: "record", instructed: ["i"] },
    ]);
    expect(held).toEqual([
      { kind: "launch", role: "verifier" },
      { kind: "reply", sessionKey: "verifier-1", reply: { action: "block", reason: "r" } },
    ]);
  });
});

describe("G1 수동 넘김 — handleStop", () => {
  it("manual PLANNER Stop(IN_REVIEW) → VERIFIER launch 없음, held에 launch 1건, 발신 allow", () => {
    const env = setup();
    const { orchestrator, store, sessions, folder, taskDir, launchCalls } = env;

    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
      modes: { planner: "manual" },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: task.id,
    };
    sessions.register("planner-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");

    const before = launchCalls.length;
    let reply: Reply | null = null;
    orchestrator.handleStop("planner-1", { session_id: "p1" }, (r) => (reply = r), () => {});

    // VERIFIER launch 없음.
    expect(launchCalls).toHaveLength(before);
    // held에 launch 1건 (hold는 버림).
    expect(task.held?.from).toBe("planner");
    expect(task.held?.actions).toEqual([{ kind: "launch", role: "verifier", instruction: instructionVerifyPlan(1) }]);
    // 발신 reply allow, 세션 idle로 멈춤.
    expect(reply).toEqual({ action: "allow" });
    expect(sessions.stateOf("planner-1")).toBe("idle");

    env.cleanup();
  });

  it("auto PLANNER Stop(IN_REVIEW) → 기존 그대로 launch (회귀)", () => {
    const env = setup();
    const { orchestrator, store, sessions, folder, taskDir, launchCalls } = env;

    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    store.state.sessions["planner-1"] = {
      role: "planner",
      project: "EWE",
      folder,
      launchedAt: 0,
      sessionIds: ["p1"],
      activeSessionId: "p1",
      switchedOnce: false,
      task: task.id,
    };
    sessions.register("planner-1", "idle");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "plan-v1.md"), "Status: IN_REVIEW\n");

    const before = launchCalls.length;
    orchestrator.handleStop("planner-1", { session_id: "p1" }, () => {}, () => {});

    // auto — launch 발생, held 없음.
    expect(launchCalls).toHaveLength(before + 1);
    expect(launchCalls[launchCalls.length - 1].role).toBe("verifier");
    expect(task.held).toBeUndefined();

    env.cleanup();
  });
});

describe("G1 proceed — normalizeHeld", () => {
  it("(a) 대상 parked → block 전달 (working)", () => {
    const env = setup();
    const { orchestrator, store, sessions, folder } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
    });
    addSession(store, "verifier-1", "verifier", task, folder);
    sessions.onStop("verifier-1", "v1", () => {}, () => {});
    expect(sessions.stateOf("verifier-1")).toBe("parked");

    task.held = {
      from: "planner",
      actions: [{ kind: "reply", sessionKey: "verifier-1", reply: { action: "block", reason: "지시" } }],
      at: new Date().toISOString(),
    };

    const r = orchestrator.proceed(task.id);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(sessions.stateOf("verifier-1")).toBe("working");
    expect(task.held).toBeNull();
    env.cleanup();
  });

  it("(b) 대상 idle VERIFIER → resume-launch (sid 있음 → 새 창)", () => {
    const env = setup();
    const { orchestrator, store, sessions, folder, launchCalls } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
    });
    addSession(store, "verifier-1", "verifier", task, folder);
    store.state.sessions["verifier-1"].activeSessionId = "v1";
    sessions.register("verifier-1", "idle");

    task.held = {
      from: "planner",
      actions: [{ kind: "reply", sessionKey: "verifier-1", reply: { action: "block", reason: "지시" } }],
      at: new Date().toISOString(),
    };

    const before = launchCalls.length;
    const r = orchestrator.proceed(task.id);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(launchCalls).toHaveLength(before + 1);
    const last = launchCalls[launchCalls.length - 1];
    expect(last.role).toBe("verifier");
    expect(last.resumeSessionId).toBe("v1");
    env.cleanup();
  });

  it("(c) 대상 working → undelivered 추가, launch 없음", () => {
    const env = setup();
    const { orchestrator, store, sessions, folder, launchCalls } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: "verifier-1", coder: null },
    });
    addSession(store, "verifier-1", "verifier", task, folder);
    sessions.register("verifier-1", "working");

    task.held = {
      from: "planner",
      actions: [{ kind: "launch", role: "verifier", instruction: "지시" }],
      at: new Date().toISOString(),
    };

    const before = launchCalls.length;
    const r = orchestrator.proceed(task.id);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(launchCalls).toHaveLength(before); // launch 없음
    expect(task.undelivered).toEqual([{ role: "verifier", text: "지시" }]);
    env.cleanup();
  });

  it("(d) 두 번째 proceed → 409", () => {
    const env = setup();
    const { orchestrator, store, folder } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    task.held = {
      from: "planner",
      actions: [{ kind: "launch", role: "verifier" }],
      at: new Date().toISOString(),
    };

    expect(orchestrator.proceed(task.id)).toEqual({ ok: true, status: 200 });
    const r2 = orchestrator.proceed(task.id);
    expect(r2.ok).toBe(false);
    expect(r2.status).toBe(409);
    env.cleanup();
  });

  it("작업 없음 → 404", () => {
    const env = setup();
    const { orchestrator } = env;
    const r = orchestrator.proceed("t-none");
    expect(r.ok).toBe(false);
    expect(r.status).toBe(404);
    env.cleanup();
  });
});

describe("G1 setMode·held 정리", () => {
  it("manual→auto 전환 시 held 자동 진행 (launch 발생, held null)", () => {
    const env = setup();
    const { orchestrator, store, folder, launchCalls } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
      modes: { planner: "manual" },
    });
    task.held = {
      from: "planner",
      actions: [{ kind: "launch", role: "verifier" }],
      at: new Date().toISOString(),
    };

    const before = launchCalls.length;
    const r = orchestrator.setMode(task.id, "planner", "auto");
    expect(r).toEqual({ ok: true, status: 200 });
    expect(task.modes?.planner).toBe("auto");
    expect(task.held).toBeNull();
    expect(launchCalls).toHaveLength(before + 1); // 자동 진행 → launch
    env.cleanup();
  });

  it("setMode — 작업 없음 404, 잘못된 mode 400", () => {
    const env = setup();
    const { orchestrator, store, folder } = env;
    expect(orchestrator.setMode("t-none", "planner", "auto").status).toBe(404);
    const task = seedTask(store, { folder });
    const bad = orchestrator.setMode(task.id, "planner", "x" as never);
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe(400);
    env.cleanup();
  });

  it("closeTask 후 held 폐기 (launch 없음)", () => {
    const env = setup();
    const { orchestrator, store, folder, launchCalls } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    task.held = {
      from: "planner",
      actions: [{ kind: "launch", role: "verifier" }],
      at: new Date().toISOString(),
    };

    const before = launchCalls.length;
    const r = orchestrator.closeTask(task.id);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(launchCalls).toHaveLength(before); // held 폐기 — launch 없음
    expect(store.state.tasks[task.id]).toBeUndefined();
    env.cleanup();
  });

  it("relaunch 성공 시 해당 역할 held 제거", () => {
    const env = setup();
    const { orchestrator, store, folder } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    task.held = {
      from: "planner",
      actions: [
        { kind: "launch", role: "verifier" },
        { kind: "launch", role: "coder" },
      ],
      at: new Date().toISOString(),
    };

    const r = orchestrator.relaunch(task.id, "verifier", "new");
    expect(r.ok).toBe(true);
    // verifier 대상 launch 제거, coder 대상 유지.
    expect(task.held?.actions).toEqual([{ kind: "launch", role: "coder" }]);
    env.cleanup();
  });
});

describe("G1 상태 뷰 — modes·held·displayStatus", () => {
  it("held 있을 때 from 역할 display your-turn, displayStatus NEEDS_DECISION", () => {
    const env = setup();
    const { orchestrator, store, sessions, folder } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
    });
    addSession(store, "planner-1", "planner", task, folder);
    sessions.register("planner-1", "idle");
    task.held = {
      from: "planner",
      actions: [{ kind: "launch", role: "verifier", instruction: "plan-v1.md를 검증해" }],
      at: new Date().toISOString(),
    };

    const state = orchestrator.getState(task.id);
    expect(state.assignedDisplay.planner).toBe("your-turn");
    expect(state.displayStatus).toBe("NEEDS_DECISION");
    expect(state.held).toEqual({ from: "planner", summary: "VERIFIER: plan-v1.md를 검증해" });
    expect(state.modes).toEqual({ planner: "auto", verifier: "auto", coder: "auto" });
    env.cleanup();
  });

  it("held 없으면 displayStatus·held null, modes 기본 auto", () => {
    const env = setup();
    const { orchestrator, store, folder } = env;
    const task = seedTask(store, {
      folder,
      assigned: { planner: "planner-1", verifier: null, coder: null },
      modes: { coder: "manual" },
    });
    addSession(store, "planner-1", "planner", task, folder);

    const state = orchestrator.getState(task.id);
    expect(state.displayStatus).toBeNull();
    expect(state.held).toBeNull();
    expect(state.modes).toEqual({ planner: "auto", verifier: "auto", coder: "manual" });
    env.cleanup();
  });
});

describe("newTask without auto launch", () => {
  it("(a) newTask는 launch하지 않음 — assigned.planner null, launch 호출 0회", () => {
    const env = setup();
    const { orchestrator, store, launchCalls } = env;
    const r = orchestrator.newTask("EWE");
    expect(r.ok).toBe(true);
    const task = store.state.tasks[r.taskId!];
    expect(task.assigned.planner).toBeNull();
    expect(launchCalls).toHaveLength(0);
    env.cleanup();
  });

  it("(b) setEndpoint 후 relaunch — launch endpoint가 선택한 값", () => {
    const env = setup();
    const { orchestrator, launchCalls } = env;
    const r = orchestrator.newTask("EWE");
    expect(r.ok).toBe(true);
    const id = r.taskId!;
    expect(orchestrator.setEndpoint(id, "planner", "local")).toEqual({ ok: true, status: 200 });
    const rel = orchestrator.relaunch(id, "planner", "new");
    expect(rel.ok).toBe(true);
    expect(launchCalls.at(-1)?.endpoint).toBe("local");
    env.cleanup();
  });

  it("(c) folder 지정 newTask — 세션 없이 bind, relaunch 시 working + launch folder", () => {
    const env = setup();
    const { orchestrator, store, sessions, launchCalls, plansDir } = env;
    fs.mkdirSync(path.join(plansDir, "261111-alpha"), { recursive: true });
    fs.writeFileSync(path.join(plansDir, "261111-alpha", "plan-v1.md"), "Status: DRAFT\n");
    const r = orchestrator.newTask("EWE", "261111-alpha");
    expect(r.ok).toBe(true);
    const id = r.taskId!;
    const task = store.state.tasks[id];
    expect(task.folder).toBe("261111-alpha");
    expect(launchCalls).toHaveLength(0);
    const bindEvents = store.readTaskEvents(id).filter((e) => e.type === "bind");
    expect(bindEvents).toHaveLength(1);
    expect(bindEvents[0].sessionKey).toBeUndefined();
    const rel = orchestrator.relaunch(id, "planner", "new");
    expect(rel.ok).toBe(true);
    const key = task.assigned.planner!;
    expect(sessions.stateOf(key)).toBe("working");
    expect(launchCalls.at(-1)?.folder).toBe("261111-alpha");
    env.cleanup();
  });

  it("(d) 첫 relaunch 이벤트에는 relaunch 키 없음, 두 번째에는 relaunch: true", () => {
    const env = setup();
    const { orchestrator, store } = env;
    const r = orchestrator.newTask("EWE");
    expect(r.ok).toBe(true);
    const id = r.taskId!;
    expect(orchestrator.relaunch(id, "planner", "new").ok).toBe(true);
    const evs1 = store.readTaskEvents(id).filter((e) => e.type === "launch");
    expect(evs1).toHaveLength(1);
    expect(evs1[0].relaunch).toBeUndefined();
    expect(orchestrator.relaunch(id, "planner", "new").ok).toBe(true);
    const evs2 = store.readTaskEvents(id).filter((e) => e.type === "launch");
    expect(evs2).toHaveLength(2);
    expect(evs2[1].relaunch).toBe(true);
    env.cleanup();
  });
});
