import {
  answeredEscalation,
  escalationsResponse,
  type AnsweredEscalation,
  type DecisionBody,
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
  fetchEscalations(): Promise<ApiResult<readonly Escalation[]>>;
  answerEscalation(id: string, answer: DecisionBody): Promise<ApiResult<AnsweredEscalation>>;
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

export const createApiClient = (fetchFn: typeof fetch): ApiClient => ({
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
          return { ok: false, message: "判断と理由をそれぞれ1〜4000文字で入力してください" };
        }
        return { ok: false, message: "回答を記録できませんでした" };
      }
      const parsed = answeredEscalation.safeParse(await response.json());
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
});
