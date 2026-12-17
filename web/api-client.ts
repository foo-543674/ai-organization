import { contextAdditionsResponse, type ContextAddition } from "../src/contract/context-additions";
import {
  DECISION_JUDGMENT_MAX_LENGTH,
  DECISION_REASON_MAX_LENGTH,
  decisionResponse,
  escalationsResponse,
  type DecisionRequestBody,
  type DecisionResponse,
  type Escalation,
} from "../src/contract/escalations";
import {
  errorResponse,
  submitRequestResponse,
  workBoardResponse,
  type SubmitRequestResponse,
  type WorkBoardTask,
} from "../src/contract/work-board";

export type ApiResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string };

/** Talks to the server through the HTTP contract only. */
export interface ApiClient {
  fetchContextAdditions(): Promise<ApiResult<readonly ContextAddition[]>>;
  fetchEscalations(): Promise<ApiResult<readonly Escalation[]>>;
  /** With `push` for an escalation that holds a push (ADR 0007), and only then. */
  answerEscalation(id: string, answer: DecisionRequestBody): Promise<ApiResult<DecisionResponse>>;
  fetchWorkBoard(): Promise<ApiResult<readonly WorkBoardTask[]>>;
  submitRequest(text: string): Promise<ApiResult<SubmitRequestResponse>>;
}

const failure = async (response: Response): Promise<{ ok: false; message: string }> => {
  const parsed = errorResponse.safeParse(await response.json().catch(() => undefined));
  return {
    ok: false,
    message: parsed.success ? parsed.data.error.message : `HTTP ${String(response.status)}`,
  };
};

const NETWORK_FAILURE = "サーバーに接続できませんでした";

/** Turns a rejected request (network failure, unreadable body) into a failed result. */
const settle = async <T>(attempt: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> => {
  try {
    return await attempt();
  } catch {
    return { ok: false, message: NETWORK_FAILURE };
  }
};

export const createApiClient = (send: typeof fetch, key?: string): ApiClient => {
  const fetchFn: typeof fetch = (url, init) => {
    if (!key) return send(url, init);
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${key}`);
    return send(url, { ...init, headers });
  };
  return {
    fetchContextAdditions: () =>
      settle(async () => {
        const response = await fetchFn("/api/context-additions");
        if (!response.ok) return { ok: false, message: "書き足しを取得できませんでした" };
        const parsed = contextAdditionsResponse.safeParse(await response.json());
        return parsed.success
          ? { ok: true, value: parsed.data.contextAdditions }
          : { ok: false, message: "サーバーの応答の形が想定と違います" };
      }),
    fetchEscalations: () =>
      settle(async () => {
        const response = await fetchFn("/api/escalations");
        if (!response.ok) return { ok: false, message: "判断の要求を取得できませんでした" };
        const parsed = escalationsResponse.safeParse(await response.json());
        return parsed.success
          ? { ok: true, value: parsed.data.escalations }
          : { ok: false, message: "サーバーの応答の形が想定と違います" };
      }),
    answerEscalation: (id, answer) =>
      settle(async () => {
        const response = await fetchFn(`/api/escalations/${encodeURIComponent(id)}/decision`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(answer),
        });
        if (!response.ok) {
          if (response.status === 409) return { ok: false, message: "すでに回答済みです" };
          if (response.status === 400) {
            const refused = errorResponse.safeParse(await response.json().catch(() => undefined));
            const code = refused.success ? refused.data.error.code : undefined;
            if (code === "push-decision-required")
              return {
                ok: false,
                message:
                  "この要求は push を止めています。「push を承認」か「push を却下」で答えてください",
              };
            if (code === "no-held-push")
              return {
                ok: false,
                message: "この要求は push を止めていません。画面を読み込み直してください",
              };
            const judgment = String(DECISION_JUDGMENT_MAX_LENGTH);
            const reason = String(DECISION_REASON_MAX_LENGTH);
            return {
              ok: false,
              message: `判断は1〜${judgment}文字、理由は1〜${reason}文字で入力してください`,
            };
          }
          return { ok: false, message: "回答を記録できませんでした" };
        }
        const parsed = decisionResponse.safeParse(await response.json());
        return parsed.success
          ? { ok: true, value: parsed.data }
          : { ok: false, message: "サーバーの応答の形が想定と違います" };
      }),
    fetchWorkBoard: () =>
      settle(async () => {
        const response = await fetchFn("/api/work-board");
        if (!response.ok) return failure(response);
        const parsed = workBoardResponse.safeParse(await response.json());
        return parsed.success
          ? { ok: true, value: parsed.data.tasks }
          : { ok: false, message: "サーバーの応答の形が想定と違います" };
      }),
    submitRequest: (text) =>
      settle(async () => {
        const response = await fetchFn("/api/requests", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
        });
        if (!response.ok) return failure(response);
        const parsed = submitRequestResponse.safeParse(await response.json());
        return parsed.success
          ? { ok: true, value: parsed.data }
          : { ok: false, message: "サーバーの応答の形が想定と違います" };
      }),
  };
};
