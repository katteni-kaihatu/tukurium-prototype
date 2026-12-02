import { useEffect } from "react";
import { Header } from "../app/Header";
import { useMainMenu } from "../main-menu/store";
import styles from "./HomePage.module.css";

/** 参加前はホームをページで開く。 */
export function HomePage() {
  const open = useMainMenu((s) => s.open);
  useEffect(() => {
    useMainMenu.getState().showWindow("home", true, true);
  }, []);
  return (
    <div className={styles.page}>
      <Header />
      {!open && (
        <main className={styles.main}>
          <section className={styles.card}>
            <h1 className={styles.title}>ツクリウム</h1>
            <p className={styles.lead}>集まる場所や、使いたいアイテムを探す。</p>
            <button
              type="button"
              className={styles.primary}
              onClick={() => {
                const menu = useMainMenu.getState();
                menu.showWindow(menu.page, true, true);
              }}
            >
              ホームを開く
            </button>
          </section>
        </main>
      )}
    </div>
  );
}
