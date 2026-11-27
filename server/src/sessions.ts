// T8 — 세션 레지스트리와 파킹. 메모리 상태 + Store 영속 정보.
// 상태 전이: launch 직후 working(새 작업 PLANNER는 unbound) → Stop 수신 시 평가 결과에 따라
// hold→parked / block→working / allow→idle → 파킹 중 close→detached(pending 제거) → 다음 Stop 재평가.
import type { Store } from "./store.js";
import { EVENT_TEXT_MAX } from "./store.js";
import type { Reply } from "./machine.js";

export type SessionState = "unbound" | "working" | "parked" | "idle" | "detached";

type Timer = ReturnType<typeof setTimeout>;

interface Pending {
  reply: (r: Reply) => void;
  timer: Timer;
  sessionId: string;
}

interface Runtime {
  state: SessionState;
  pending?: Pending;
}

export interface SessionsOptions {
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (t: Timer) => void;
  onNotify?: (sessionKey: string, key: string, level: "info" | "warn", message: string) => void;
  onChange?: (sessionKey: string) => void;
}

export class Sessions {
  private runtimes = new Map<string, Runtime>();
  private store: Store;
  private parkLimitSec: number;
  private setTimer: (fn: () => void, ms: number) => Timer;
  private clearTimer: (t: Timer) => void;
  // Orchestrator가 설정 (session_id 전환 notify 전달 — sessionKey로 작업 채널 라우팅).
  onNotify?: (sessionKey: string, key: string, level: "info" | "warn", message: string) => void;
  // Orchestrator가 설정 (Stop 처리 밖 상태 변경 → state 브로드캐스트).
  onChange?: (sessionKey: string) => void;

  constructor(store: Store, parkLimitSec: number, opts: SessionsOptions = {}) {
    this.store = store;
    this.parkLimitSec = parkLimitSec;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t));
    this.onNotify = opts.onNotify;
    this.onChange = opts.onChange;
  }

  // 세션의 초기 상태 등록 (T9 launcher가 호출).
  register(sessionKey: string, state: SessionState): void {
    this.runtimes.set(sessionKey, { state });
  }

  stateOf(sessionKey: string): SessionState | undefined {
    return this.runtimes.get(sessionKey)?.state;
  }

  // parkLimitSec 갱신 (G2 설정 저장 시). 이미 걸린 타이머는 그대로 — 이후 파킹부터 적용.
  setParkLimit(sec: number): void {
    this.parkLimitSec = sec;
  }

  // Stop 수신. session_id 처리(R3-1) 후 pending 등록·파킹.
  // 비활성 session_id의 Stop은 평가 없이 즉시 allow — { handled: true } 반환.
  onStop(
    sessionKey: string,
    claudeSessionId: string,
    reply: (r: Reply) => void,
    onClose: (cb: () => void) => void,
  ): { handled: boolean } {
    let info = this.store.state.sessions[sessionKey];
    if (!info) {
      info = {
        role: "planner",
        project: "",
        folder: null,
        launchedAt: 0,
        sessionIds: [],
        activeSessionId: null,
        switchedOnce: false,
        task: null, // 서버 밖 세션 — 배정 게이트에서 allow.
      };
      this.store.state.sessions[sessionKey] = info;
    }

    // session_id 처리 (plan-v3 §6-1 R3-1) — 빈 id면 건너뜀 (W2).
    if (claudeSessionId !== "") {
      if (!info.sessionIds.includes(claudeSessionId)) {
        info.sessionIds.push(claudeSessionId);
        if (info.activeSessionId === null) info.activeSessionId = claudeSessionId;
      }
      if (claudeSessionId !== info.activeSessionId) {
        if (!info.switchedOnce) {
          // 활성 전환 1회: 이전 활성의 pending을 allow로 해제 + notify + switchedOnce.
          const prev = info.activeSessionId;
          info.activeSessionId = claudeSessionId;
          info.switchedOnce = true;
          this.releasePending(sessionKey, { action: "allow" });
          this.onNotify?.(sessionKey, `switch-${sessionKey}`, "warn", `세션 전환 감지 — 이전 세션(${prev})을 allow로 해제했습니다`);
          this.store.save();
        } else {
          // 그 외 비활성 session_id의 Stop — 평가 없이 즉시 allow.
          reply({ action: "allow" });
          return { handled: true };
        }
      }
    }

    // pending 등록 + 파킹 + 타이머. 세션별 훅 timeout이 있으면 min(parkLimitSec, hookTimeoutSec − 300) (G2).
    const runtime = this.getOrCreate(sessionKey);
    this.releasePending(sessionKey, { action: "allow" }); // 기존 pending이 있으면 방출.
    const parkSec = info.hookTimeoutSec
      ? Math.min(this.parkLimitSec, info.hookTimeoutSec - 300)
      : this.parkLimitSec;
    const timer = this.setTimer(() => this.onParkTimeout(sessionKey), parkSec * 1000);
    const pending: Pending = { reply, timer, sessionId: claudeSessionId };
    runtime.pending = pending;
    runtime.state = "parked";
    onClose(() => this.handleClose(sessionKey, pending));
    return { handled: false };
  }

  // 평가 결과 적용: pending을 reply로 방출하고 상태 전이 + reply 이벤트 기록 (W3).
  // note: allow일 때 기록할 reason (unassigned, task-closed 등). 없으면 reason 키 생략.
  resolve(sessionKey: string, r: Reply, note?: string): void {
    const runtime = this.runtimes.get(sessionKey);
    if (!runtime?.pending) return;
    this.clearTimer(runtime.pending.timer);
    runtime.pending.reply(r);
    runtime.pending = undefined;
    runtime.state = r.action === "block" ? "working" : "idle";
    const event: { type: "reply"; sessionKey: string; action: "allow" | "block"; reason?: string } = {
      type: "reply",
      sessionKey,
      action: r.action,
    };
    if (r.action === "block") event.reason = r.reason.slice(0, EVENT_TEXT_MAX);
    else if (note) event.reason = note;
    this.store.appendSessionEvent(sessionKey, event);
  }

  private getOrCreate(sessionKey: string): Runtime {
    let runtime = this.runtimes.get(sessionKey);
    if (!runtime) {
      runtime = { state: "working" };
      this.runtimes.set(sessionKey, runtime);
    }
    return runtime;
  }

  private releasePending(sessionKey: string, r: Reply): void {
    const runtime = this.runtimes.get(sessionKey);
    if (runtime?.pending) {
      this.clearTimer(runtime.pending.timer);
      runtime.pending.reply(r);
      runtime.pending = undefined;
    }
  }

  // parkLimitSec 만료 — reply allow, 상태 idle, 이벤트 기록.
  private onParkTimeout(sessionKey: string): void {
    const runtime = this.runtimes.get(sessionKey);
    if (!runtime?.pending) return;
    this.clearTimer(runtime.pending.timer);
    runtime.pending.reply({ action: "allow" });
    runtime.pending = undefined;
    runtime.state = "idle";
    this.store.appendSessionEvent(sessionKey, { type: "reply", sessionKey, action: "allow", reason: "park-timeout" });
    this.onChange?.(sessionKey);
  }

  // 현재 pending의 연결이 닫혔을 때만 detached (이미 방출·교체된 요청의 close는 무시 — plan-v4 A-1).
  private handleClose(sessionKey: string, pending: Pending): void {
    const runtime = this.runtimes.get(sessionKey);
    if (!runtime || runtime.pending !== pending) return;
    this.clearTimer(pending.timer);
    runtime.pending = undefined;
    runtime.state = "detached";
    this.store.appendSessionEvent(sessionKey, { type: "detach", sessionKey });
    this.onChange?.(sessionKey);
  }
}
