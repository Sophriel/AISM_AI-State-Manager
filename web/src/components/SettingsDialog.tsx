// G2 + G-11 — 설정 모달. Stop 훅 최대 대기(분) + 역할별 세션 파라미터를 aism.config.json에 저장.
import { useEffect, useState } from "react";
import { EFFORT_LEVELS, getSettings, saveSettings, type EffortLevel, type RoleName } from "../api";

const ROLE_ORDER: RoleName[] = ["planner", "verifier", "coder"];
const ROLE_LABELS: Record<RoleName, string> = { planner: "PLANNER", verifier: "VERIFIER", coder: "CODER" };

type RoleForm = { compact: string; effort: EffortLevel | "" };

function SettingsDialog({ onClose }: { onClose: () => void }) {
  const [value, setValue] = useState("");
  const [roles, setRoles] = useState<Record<RoleName, RoleForm>>({
    planner: { compact: "", effort: "" },
    verifier: { compact: "", effort: "" },
    coder: { compact: "", effort: "" },
  });
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getSettings()
      .then((s) => {
        if (!cancelled) {
          setValue(String(s.hookWaitMin));
          const form = (r: RoleName): RoleForm => ({
            compact: s.roles[r].autoCompactWindow === null ? "" : String(s.roles[r].autoCompactWindow),
            effort: s.roles[r].effort ?? "",
          });
          setRoles({ planner: form("planner"), verifier: form("verifier"), coder: form("coder") });
          setLoaded(true);
        }
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, []);

  const num = Number(value);
  const compactOk = (c: string) =>
    c === "" || (Number.isInteger(Number(c)) && Number(c) >= 10000 && Number(c) <= 1000000);
  const valid =
    loaded && Number.isInteger(num) && num >= 10 && num <= 120 && ROLE_ORDER.every((r) => compactOk(roles[r].compact));

  const save = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      await saveSettings({
        hookWaitMin: num,
        roles: {
          planner: {
            autoCompactWindow: roles.planner.compact === "" ? null : Number(roles.planner.compact),
            effort: roles.planner.effort === "" ? null : roles.planner.effort,
          },
          verifier: {
            autoCompactWindow: roles.verifier.compact === "" ? null : Number(roles.verifier.compact),
            effort: roles.verifier.effort === "" ? null : roles.verifier.effort,
          },
          coder: {
            autoCompactWindow: roles.coder.compact === "" ? null : Number(roles.coder.compact),
            effort: roles.coder.effort === "" ? null : roles.coder.effort,
          },
        },
      });
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const patchRole = (r: RoleName, patch: Partial<RoleForm>) => {
    setRoles((prev) => ({ ...prev, [r]: { ...prev[r], ...patch } }));
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="settings-dialog" onClick={(e) => e.stopPropagation()}>
        <h2>설정</h2>
        <label>
          Stop 훅 최대 대기(분)
          <input
            type="number"
            min={10}
            max={120}
            step={1}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </label>
        <p className="hint">새로 띄우는 세션부터 적용됩니다.</p>
        <h3>역할별 세션</h3>
        <table className="role-params">
          <thead>
            <tr>
              <th>역할</th>
              <th>autocompact (토큰)</th>
              <th>effort</th>
            </tr>
          </thead>
          <tbody>
            {ROLE_ORDER.map((r) => (
              <tr key={r}>
                <td>{ROLE_LABELS[r]}</td>
                <td>
                  <input
                    type="number"
                    min={10000}
                    max={1000000}
                    step={1000}
                    placeholder="기본"
                    value={roles[r].compact}
                    onChange={(e) => patchRole(r, { compact: e.target.value })}
                  />
                </td>
                <td>
                  <select
                    value={roles[r].effort}
                    onChange={(e) => patchRole(r, { effort: e.target.value as EffortLevel | "" })}
                  >
                    <option value="">기본</option>
                    {EFFORT_LEVELS.map((lv) => (
                      <option key={lv} value={lv}>
                        {lv}
                      </option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="hint">역할 값이 엔드포인트 설정보다 우선합니다. 빈칸·기본 = 지정 안 함.</p>
        {error && <p className="error">{error}</p>}
        <div className="control-row">
          <button type="button" onClick={() => void save()} disabled={busy || !valid}>
            저장
          </button>
          <button type="button" onClick={onClose}>
            취소
          </button>
        </div>
      </div>
    </div>
  );
}

export default SettingsDialog;