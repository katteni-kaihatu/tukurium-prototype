import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { AvatarFace } from "../app/AvatarFace";
import { useApp } from "../app/store";
import { CreateSessionDialog } from "./CreateSessionDialog";
import styles from "./MainMenu.module.css";
import m from "./Market.module.css";
import { enterSession } from "./sessionActions";
import { useMainMenu } from "./store";

export function SessionsPage() {
  const { sessions, sessionsLoaded, session, status, client, me } = useApp();
  const { queries, selected, pendingSession, sessionError, editAfterJoin } = useMainMenu();
  const [creating, setCreating] = useState(false);
  const navigate = useNavigate();
  const query = queries.sessions.trim().toLocaleLowerCase();
  const list = sessions.filter((s) =>
    `${s.name} ${s.owner.name} ${s.participants.map((p) => p.name).join(" ")}`
      .toLocaleLowerCase()
      .includes(query),
  );
  const chosen = list.find((s) => s.id === selected.sessions) ?? list[0];
  return (
    <>
      <div className={`${styles.toolbar} ${styles.toolbarTop}`}>
        <input
          aria-label="セッションを検索"
          placeholder="セッション名・参加者で検索"
          value={queries.sessions}
          onChange={(e) => useMainMenu.getState().setQuery("sessions", e.target.value)}
        />
        <button
          className={styles.button}
          type="button"
          disabled={status !== "online"}
          onClick={() => client.send({ t: "sessions.list" })}
        >
          更新
        </button>
        <button
          className={styles.primary}
          type="button"
          aria-haspopup="dialog"
          onClick={() => setCreating(true)}
        >
          セッションを作る
        </button>
      </div>
      {editAfterJoin && (
        <p className={styles.notice}>
          編集する場所を選んでください。参加後にワークスペースを開きます。
          <button
            type="button"
            className={styles.button}
            onClick={() => useMainMenu.setState({ editAfterJoin: null })}
          >
            編集を取り消す
          </button>
        </p>
      )}
      {creating && <CreateSessionDialog onClose={() => setCreating(false)} />}
      {sessionError && (
        <p role="alert" className={styles.error}>
          {sessionError}
        </p>
      )}
      {status !== "online" && (
        <p role="status" className={styles.notice}>
          接続を確認しています。表示内容は最後に受け取ったものです。
        </p>
      )}
      {!sessionsLoaded ? (
        <p role="status">セッションを読み込んでいます…</p>
      ) : (
        <div className={styles.split}>
          <div className={styles.list}>
            {list.length === 0 && (
              <p className={styles.empty}>
                {query
                  ? "検索に一致するセッションはありません。"
                  : "開いているセッションはありません。新しく作れます。"}
              </p>
            )}
            <div className={`${m.grid} ${m.sessionGrid}`}>
              {list.map((s) => (
                <button
                  type="button"
                  key={s.id}
                  className={m.card}
                  aria-pressed={chosen?.id === s.id}
                  aria-label={s.name}
                  onClick={() => useMainMenu.getState().select("sessions", s.id)}
                >
                  <span className={`${m.cardArt} ${m.sessionArt}`}>
                    {s.participants.slice(0, 4).map((p) => (
                      <span key={p.id} className={`${styles.avatar} ${styles.sessionFace}`}>
                        <AvatarFace user={p} />
                      </span>
                    ))}
                    <span className={m.kindTag}>
                      {session?.id === s.id ? "参加中" : `${s.count}人`}
                    </span>
                  </span>
                  <span className={m.cardCopy}>
                    <b>{s.name}</b>
                    <span className={m.author}>
                      {s.participants.map((p) => p.name).join("・") || "参加者を待っています"}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </div>
          {chosen && (
            <aside className={styles.detail} aria-label="セッションの詳細">
              <span className={styles.eyebrow}>セッション</span>
              <h2>{chosen.name}</h2>
              <p className={styles.muted}>持ち主: {chosen.owner.name}</p>
              <h3>参加者 {chosen.count}人</h3>
              <ul className={styles.people}>
                {chosen.participants.map((p) => (
                  <li key={p.id}>
                    <span className={styles.avatar}>
                      <AvatarFace user={p} />
                    </span>
                    {p.name}
                    {p.id === chosen.owner.id && <small>持ち主</small>}
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className={styles.primary}
                disabled={status !== "online" || pendingSession}
                onClick={() =>
                  void enterSession({ t: "session.join", sessionId: chosen.id }, navigate)
                }
              >
                {pendingSession
                  ? "参加しています…"
                  : session?.id === chosen.id
                    ? "このセッションに戻る"
                    : session
                      ? "このセッションに移動する"
                      : "このセッションに参加する"}
              </button>
              {session?.id === chosen.id && (
                <button
                  type="button"
                  className={styles.button}
                  onClick={() => {
                    if (session.owner === me?.id) {
                      if (
                        window.confirm(
                          "セッションを閉じますか？ 参加中の全員が退出します。作ったプロジェクトは残ります。",
                        )
                      )
                        client.send({ t: "session.close" });
                    } else navigate("/");
                  }}
                >
                  {session.owner === me?.id ? "セッションを閉じる" : "セッションを出る"}
                </button>
              )}
            </aside>
          )}
        </div>
      )}
    </>
  );
}
