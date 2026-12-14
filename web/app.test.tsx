import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkBoardTask } from "../src/contract/work-board";
import type { ApiClient } from "./api-client";
import { App } from "./app";

afterEach(cleanup);

const claimed: WorkBoardTask = {
  id: "t-1",
  request: "資料を集めて",
  state: "claimed",
  claimedBy: "agent-a",
  createdAt: "2026-12-14T00:00:00.000Z",
  claimedAt: "2026-12-14T00:01:00.000Z",
};

const fakeApi = (initial: readonly WorkBoardTask[]) => {
  let tasks = initial;
  const submitted: string[] = [];
  const api: ApiClient = {
    fetchWorkBoard: () => Promise.resolve({ ok: true, value: tasks }),
    submitRequest: (text) => {
      submitted.push(text);
      tasks = [
        ...tasks,
        { id: "t-2", request: text, state: "unclaimed", createdAt: "2026-12-14T00:02:00.000Z" },
      ];
      return Promise.resolve({ ok: true, value: { taskId: "t-2" } });
    },
  };
  return { api, submitted };
};

describe("App", () => {
  it("shows each task with the agent working on it", async () => {
    render(<App api={fakeApi([claimed]).api} />);
    expect(await screen.findByText("資料を集めて")).toBeDefined();
    expect(screen.getByText("agent-a が進めています")).toBeDefined();
  });

  it("submits a request and shows it on the refreshed board", async () => {
    const { api, submitted } = fakeApi([]);
    render(<App api={api} />);
    await screen.findByText("仕事はまだありません。");
    fireEvent.change(screen.getByLabelText("依頼"), { target: { value: "比較して" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "依頼する" }));
      await Promise.resolve();
    });
    expect(submitted).toEqual(["比較して"]);
    expect(await screen.findByText("まだ誰も引き受けていません")).toBeDefined();
  });

  it("shows a completed task with the agent that finished it and its artifact", async () => {
    const completed: WorkBoardTask = {
      ...claimed,
      state: "completed",
      completedAt: "2026-12-14T00:02:00.000Z",
      artifact: "集めた資料の一覧",
    };
    render(<App api={fakeApi([completed]).api} />);
    expect(await screen.findByText("agent-a が完了しました")).toBeDefined();
    expect(screen.getByText("集めた資料の一覧")).toBeDefined();
  });

  it("reloads the board on its own so progress appears without a page reload", async () => {
    let tasks: readonly WorkBoardTask[] = [];
    const api: ApiClient = {
      fetchWorkBoard: () => Promise.resolve({ ok: true, value: tasks }),
      submitRequest: () => Promise.resolve({ ok: false, message: "unused" }),
    };
    render(<App api={api} refreshMs={20} />);
    await screen.findByText("仕事はまだありません。");
    tasks = [claimed];
    expect(await screen.findByText("agent-a が進めています")).toBeDefined();
  });

  it("shows the server's message when loading the board fails", async () => {
    const api: ApiClient = {
      fetchWorkBoard: () => Promise.resolve({ ok: false, message: "HTTP 500" }),
      submitRequest: () => Promise.resolve({ ok: false, message: "unused" }),
    };
    render(<App api={api} />);
    expect((await screen.findByRole("alert")).textContent).toBe("HTTP 500");
  });
});
