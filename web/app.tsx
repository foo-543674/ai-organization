import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import type { WorkBoardTask } from "../src/contract/work-board";
import type { ApiClient, ApiResult } from "./api-client";
import { WorkBoardList } from "./work-board-list";

type Board =
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly tasks: readonly WorkBoardTask[] }
  | { readonly status: "failed"; readonly message: string };

const toBoard = (result: ApiResult<readonly WorkBoardTask[]>): Board =>
  result.ok
    ? { status: "loaded", tasks: result.value }
    : { status: "failed", message: result.message };

/** How often the board is reloaded, so agents' progress shows up without a page reload. */
export const BOARD_REFRESH_MS = 3000;

/** The owner's single entry point: submit a request and see who is working on what. */
export const App = ({
  api,
  refreshMs = BOARD_REFRESH_MS,
}: {
  readonly api: ApiClient;
  readonly refreshMs?: number;
}) => {
  const [board, setBoard] = useState<Board>({ status: "loading" });
  const [text, setText] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const result = await api.fetchWorkBoard();
    setBoard(toBoard(result));
  }, [api]);

  useEffect(() => {
    let active = true;
    const load = () => {
      void api.fetchWorkBoard().then((result) => {
        if (!active) return;
        setBoard(toBoard(result));
      });
    };
    load();
    const timer = setInterval(load, refreshMs);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [api, refreshMs]);

  const submit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    const result = await api.submitRequest(text);
    if (!result.ok) {
      setSubmitError(result.message);
      return;
    }
    setSubmitError(null);
    setText("");
    await refresh();
  };

  return (
    <main>
      <h1>AI の組織</h1>
      <form onSubmit={(event) => void submit(event)}>
        <label>
          依頼
          <textarea
            value={text}
            onChange={(event) => {
              setText(event.target.value);
            }}
          />
        </label>
        <button type="submit">依頼する</button>
        {submitError !== null && <p role="alert">{submitError}</p>}
      </form>
      <h2>誰が何を進めているか</h2>
      {board.status === "loading" && <p>読み込み中…</p>}
      {board.status === "failed" && <p role="alert">{board.message}</p>}
      {board.status === "loaded" && <WorkBoardList tasks={board.tasks} />}
    </main>
  );
};
