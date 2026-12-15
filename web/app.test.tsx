import type { ContextAddition } from "../src/contract/context-additions";
import type { Escalation } from "../src/contract/escalations";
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
    fetchContextAdditions: () => Promise.resolve({ ok: true, value: [] }),
    fetchEscalations: () => Promise.resolve({ ok: true, value: [] }),
    answerEscalation: () => Promise.resolve({ ok: false, message: "unused" }),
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
  it("polls for context and shows every owner review line as an addition", async () => {
    let rows: readonly ContextAddition[] = [];
    const api: ApiClient = {
      ...fakeApi([]).api,
      fetchContextAdditions: () => Promise.resolve({ ok: true, value: rows }),
    };
    render(<App api={api} refreshMs={20} />);
    await screen.findByText("仕事はまだありません。");
    const facts = {
      taskId: claimed.id,
      escalationId: "q",
      addedBy: "c",
      addedAt: claimed.createdAt,
      text: "first\nsecond",
    };
    rows = [
      {
        ...facts,
        id: "1",
        layer: "universal-way-of-thinking",
        owner: "owner",
        placement: "awaiting-owner-review",
        location: "owner.md",
        appended: "## 2026-12-15T00:00:00.000Z\n\nfirst\r\nsecond\n\n",
      },
      {
        ...facts,
        id: "2",
        layer: "purpose-context",
        owner: "organization",
        placement: "applied",
        location: "org.md",
      },
      { ...facts, id: "3", layer: "one-off", owner: "task", placement: "kept-with-task" },
    ];
    await screen.findByText("普遍の考え方・振る舞い");
    expect(screen.getByText("owner.md")).toBeDefined();
    expect(screen.getByText(/\+ ## /).textContent).toBe(
      "+ ## 2026-12-15T00:00:00.000Z\n+\n+ first\n+ second\n+",
    );
    expect(screen.getByText(/差分を確かめてください/)).toBeDefined();
    expect(screen.getByText("組織のコンテキストに反映しました")).toBeDefined();
    expect(screen.getByText("org.md")).toBeDefined();
    expect(screen.getByText(/この Task の中だけ/)).toBeDefined();
  });

  it("polls for questions and moves the submitted decision into answered items", async () => {
    const open = {
      id: "q",
      taskId: claimed.id,
      taskRequest: claimed.request,
      question: "どちらにしますか",
      raisedAt: claimed.createdAt,
      raisedBy: "agent-a",
      state: "open" as const,
    };
    let rows: readonly Escalation[] = [];
    const api: ApiClient = {
      ...fakeApi([]).api,
      fetchEscalations: () => Promise.resolve({ ok: true, value: rows }),
      answerEscalation: (id, answer) => {
        const value = {
          ...open,
          id,
          state: "answered" as const,
          ...answer,
          decidedAt: open.raisedAt,
        };
        rows = [value];
        return Promise.resolve({ ok: true, value });
      },
    };
    render(<App api={api} refreshMs={20} />);
    await screen.findByText("仕事はまだありません。");
    rows = [open];
    await screen.findByText(`判断が要ること: ${open.question}`);
    expect(screen.getByText(`依頼: ${open.taskRequest}`)).toBeDefined();
    expect(screen.getByText("agent-a から")).toBeDefined();
    fireEvent.change(screen.getByLabelText("判断"), { target: { value: "A案" } });
    fireEvent.change(screen.getByLabelText("理由"), { target: { value: "早い" } });
    fireEvent.click(screen.getByRole("button", { name: "答える" }));
    await screen.findByText("A案");
    expect(screen.getByText("早い")).toBeDefined();
    expect(screen.queryByRole("button", { name: "答える" })).toBeNull();
  });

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

  it("shows an abandoned task with how its agent's run ended and the end of its output", async () => {
    const abandoned: WorkBoardTask = {
      ...claimed,
      state: "abandoned",
      abandonedAt: "2026-12-14T00:02:00.000Z",
      runEnding: "ended-without-result",
      outputTail: "コンテキストのファイルを読む許可がありませんでした",
    };
    render(<App api={fakeApi([abandoned]).api} />);
    expect(
      await screen.findByText(
        "agent-a が成果の報告も判断の要求もせずに終わりました。この仕事は止まっています (続けるにはもう一度依頼してください)",
      ),
    ).toBeDefined();
    const output = screen.getByRole("region", { name: "エージェントの出力の末尾" });
    expect(output.textContent).toBe("コンテキストのファイルを読む許可がありませんでした");
  });

  it("shows no output section for an abandoned task whose agent printed nothing", async () => {
    const abandoned: WorkBoardTask = {
      ...claimed,
      state: "abandoned",
      abandonedAt: "2026-12-14T00:02:00.000Z",
      runEnding: "timed-out",
      outputTail: "",
    };
    render(<App api={fakeApi([abandoned]).api} />);
    expect(await screen.findByText(/agent-a が時間切れで止められました/)).toBeDefined();
    expect(screen.queryByRole("region", { name: "エージェントの出力の末尾" })).toBeNull();
  });

  it("reloads the board on its own so progress appears without a page reload", async () => {
    let tasks: readonly WorkBoardTask[] = [];
    const api: ApiClient = {
      ...fakeApi([]).api,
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
      ...fakeApi([]).api,
      fetchWorkBoard: () => Promise.resolve({ ok: false, message: "HTTP 500" }),
      submitRequest: () => Promise.resolve({ ok: false, message: "unused" }),
    };
    render(<App api={api} />);
    expect((await screen.findByRole("alert")).textContent).toBe("HTTP 500");
  });
});
