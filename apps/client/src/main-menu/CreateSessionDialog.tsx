import { useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useApp } from "../app/store";
import styles from "./MainMenu.module.css";
import m from "./Market.module.css";
import { enterSession } from "./sessionActions";
import { useMainMenu } from "./store";

/**
 * 新しいセッションを作るモーダル。名前を決めて作り、そのまま参加する。
 * world を渡すと、そのワールドでセッションを開く。名前の初めの値は、ワールドの名前にする。
 */
export function CreateSessionDialog({
  world,
  onClose,
}: {
  world?: { releaseId: string; name: string };
  onClose(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const navigate = useNavigate();
  const { myName, status } = useApp();
  const pending = useMainMenu((s) => s.pendingSession);
  const error = useMainMenu((s) => s.sessionError);
  const [name, setName] = useState((world?.name ?? `${myName} の作業部屋`).slice(0, 64));
  const nameId = useId();
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  const submit = async () => {
    if (!name.trim()) return;
    const entered = await enterSession(
      world
        ? { t: "session.create", name: name.trim(), worldReleaseId: world.releaseId }
        : { t: "session.create", name: name.trim() },
      navigate,
    );
    if (entered) onClose();
  };
  return (
    <dialog
      ref={ref}
      className={`${m.dialog} ${m.dialogSmall}`}
      aria-label="セッションを作る"
      data-workspace-popover
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <form
        className={m.dialogBody}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className={m.dialogHead}>
          <h2>セッションを作る</h2>
          <span className={m.grow} />
          <button type="button" className={m.close} aria-label="閉じる" onClick={onClose}>
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        <div className={styles.field}>
          <label htmlFor={nameId}>セッションの名前</label>
          <input
            id={nameId}
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={64}
            required
          />
          <p className={styles.muted}>
            {world ? `ワールド：${world.name}` : "ワールドは、あとで選んで変えられます。"}
          </p>
        </div>
        {error && (
          <p className={m.warn} role="alert">
            {error}
          </p>
        )}
        <div className={m.dialogFoot}>
          <span className={m.grow} />
          <button type="button" className={m.secondary} onClick={onClose}>
            キャンセル
          </button>
          <button
            type="submit"
            className={m.primary}
            disabled={status !== "online" || pending || !name.trim()}
          >
            {pending ? "作っています…" : "作って参加する"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
