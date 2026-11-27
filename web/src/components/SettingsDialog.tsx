// G2 — 설정 모달. Stop 훅 최대 대기(분)를 aism.config.json에 저장.
import { useEffect, useState } from "react";
import { getSettings, saveSettings } from "../api";

function SettingsDialog({ onClose }: { onClose: () => void }) {
  const [value, setValue] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getSettings()
      .then((s) => {
        if (!cancelled) {
          setValue(String(s.hookWaitMin));
          setLoaded(true);
        }
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, []);

  const num = Number(value);
  const valid = loaded && Number.isInteger(num) && num >= 10 && num <= 120;

  const save = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      await saveSettings(num);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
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
