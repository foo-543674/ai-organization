import { timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import type { AgentIdentity } from "../../domain/agent-identity.js";
import { addContext, type AddContextDeps } from "../../application/add-context.js";
import { showContextAdditions } from "../../application/show-context-additions.js";
import { addContextBody, type ContextAdditionsResponse } from "../../contract/context-additions.js";
import { toContextAddition } from "./to-context-addition.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AcceptRequestDeps } from "../../application/accept-request.js";
import { acceptRequest } from "../../application/accept-request.js";
import { answerEscalation } from "../../application/answer-escalation.js";
import { raiseEscalation, type RaiseEscalationDeps } from "../../application/raise-escalation.js";
import { showEscalations } from "../../application/show-escalations.js";
import {
  decisionRequestBody,
  raiseEscalationBody,
  type DecisionResponse,
  type EscalationsResponse,
  type RaiseEscalationResponse,
} from "../../contract/escalations.js";
import { claimTaskForAgent } from "../../application/claim-task.js";
import { reportTaskResult } from "../../application/report-task-result.js";
import { showWorkBoard, type ShowWorkBoardDeps } from "../../application/show-work-board.js";
import {
  claimTaskBody,
  reportTaskBody,
  submitRequestBody,
  type SubmitRequestResponse,
  type WorkBoardResponse,
} from "../../contract/work-board.js";
import {
  commitTaskCode,
  openTaskPullRequest,
  showTaskPullRequest,
  updateTaskPullRequest,
  pushTaskCode,
  readTaskChecks,
  updateTaskBranch,
  replyToTaskComment,
  type PublishRefused,
  type PublishTaskCodeDeps,
} from "../../application/publish-task-code.js";
import {
  commentReplyBody,
  commitBody,
  pullRequestBody,
  pullRequestUpdateBody,
  type BranchUpdateResponse,
  type CommentReplyResponse,
  type PushResponse,
} from "../../contract/code-publication.js";
import { parseArtifactText } from "../../domain/artifact-text.js";
import {
  parseCommentReplyText,
  parseCommitMessage,
  parsePullRequestBody,
  parsePullRequestTitle,
} from "../../domain/code-change-text.js";
import { parseEscalationId, parseTaskId, type OrganizationId } from "../../domain/ids.js";
import { parseTarget } from "../../domain/pull-request-discussion.js";
import { ok, unreachable, type Result } from "../../domain/result.js";
import { sendError, sendJson } from "./json-response.js";
import { readJsonBody, type BodyReadFailure } from "./read-json-body.js";
import { serveStatic } from "./serve-static.js";
import { toEscalation } from "./to-escalation.js";
import { toWorkBoardTask } from "./to-work-board-task.js";

export interface RequestListenerDeps
  extends
    AcceptRequestDeps,
    RaiseEscalationDeps,
    AddContextDeps,
    PublishTaskCodeDeps,
    ShowWorkBoardDeps {
  readonly organizationId: OrganizationId;
  /** Host header values the server answers to, e.g. "127.0.0.1:8787" (DNS rebinding guard). */
  readonly allowedHosts: readonly string[];
  readonly webRoot: string;
  readonly reportError: (error: unknown) => void;
}

type Listener = (req: IncomingMessage, res: ServerResponse) => void;

const RAISE_PATH = /^\/api\/tasks\/([^/]+)\/escalations$/;
const CONTEXT_PATH = /^\/api\/escalations\/([^/]+)\/context$/;
const DECISION_PATH = /^\/api\/escalations\/([^/]+)\/decision$/;
const CLAIM_PATH = /^\/api\/tasks\/([^/]+)\/claim$/;
const REPORT_PATH = /^\/api\/tasks\/([^/]+)\/report$/;
const PUBLISH_PATH =
  /^\/api\/tasks\/([^/]+)\/(commits|push|branch-update|pull-request(?:\/(?:update|show))?|checks|comment-replies)$/;

const forbidden = (res: ServerResponse): void => {
  sendError(res, 403, "forbidden", "Operation not permitted");
};

/** The HTTP answer to a refused publication of a task's code changes (ADR 0007). */
const sendPublishRefusal = (res: ServerResponse, refused: PublishRefused): void => {
  switch (refused.kind) {
    case "not-permitted":
      forbidden(res);
      return;
    case "not-found":
      sendError(res, 404, "not-found", "Task not found");
      return;
    case "not-claimed":
      sendError(res, 409, "not-claimed", "Claim the task before publishing its changes");
      return;
    case "claimed-by-another-agent":
      sendError(res, 409, "claimed-by-another-agent", "Task is claimed by another agent");
      return;
    case "already-completed":
      sendError(res, 409, "already-completed", "Task is already completed");
      return;
    case "abandoned":
      sendError(res, 409, "abandoned", "Task was abandoned after its agent's run ended");
      return;
    case "publication-not-configured":
      sendError(res, 409, refused.kind, "This organization does not publish code changes");
      return;
    case "run-not-found":
      sendError(res, 409, refused.kind, "No running run of this agent has the task's worktree");
      return;
    case "no-changes":
      sendError(res, 409, refused.kind, "The worktree has no changes to commit");
      return;
    case "nothing-to-push":
      sendError(res, 409, refused.kind, "There are no commits to push; commit first");
      return;
    case "comment-not-found":
      sendError(
        res,
        404,
        refused.kind,
        "No such comment was handed to this task; reply only with a --to the description names",
      );
      return;
    case "already-replied":
      sendError(res, 409, refused.kind, "That comment was already replied to; go on");
      return;
    case "pull-request-not-found":
      sendError(
        res,
        409,
        refused.kind,
        "No open pull request for this task's branch; open it with aiorg pr first",
      );
      return;
    case "not-pushed":
      sendError(res, 409, refused.kind, "Nothing was pushed for this task yet; push first");
      return;
    case "content-refused": {
      const where = refused.findings
        .map(
          (finding) =>
            `${finding.what === "secret" ? "a secret" : "a business term"} in ${finding.where}`,
        )
        .join("; ");
      // A pull request's title and body are sent again as a whole, so no commit needs replacing.
      const inPullRequest = refused.findings.every((finding) =>
        finding.where.startsWith("pull request "),
      );
      sendError(
        res,
        422,
        refused.kind,
        inPullRequest
          ? `Refused to publish: ${where}. Remove it there and run the same aiorg pr command again.`
          : `Refused to publish: ${where}. Remove it there, then replace the commits not yet pushed with one clean commit (aiorg commit --replace-unpushed) and push again.`,
      );
      return;
    }
    case "content-check-unavailable":
      sendError(res, 503, refused.kind, `Nothing is published unchecked: ${refused.reason}`);
      return;
    case "workflow-needs-approval":
      // Turned into an escalation by the use case; never answered as such.
      sendError(res, 409, refused.kind, "The push needs the owner's approval");
      return;
    case "changed-since-approval":
      sendError(res, 409, refused.kind, "The task's commits changed while pushing; push again");
      return;
    case "uncommitted-changes":
      sendError(
        res,
        409,
        refused.kind,
        "The worktree has changes not committed yet; commit them first, then update the branch",
      );
      return;
    case "push-rejected":
      sendError(
        res,
        409,
        refused.kind,
        `The owner rejected pushing ${refused.commit} (escalation ${refused.escalationId}): ${refused.reason} Change the workflow, replace the commits not yet pushed (aiorg commit --replace-unpushed) and push again.`,
      );
      return;
    case "push-awaits-approval":
      sendError(
        res,
        409,
        refused.kind,
        `Nothing is pushed yet: the push waits for the owner's approval (escalation ${refused.escalationId}). The server pushes it if the owner approves; open the pull request after that.`,
      );
      return;
    case "git-failed":
    case "github-failed":
      sendError(res, 502, refused.kind, refused.reason);
      return;
    default:
      unreachable(refused);
  }
};

const isJson = (contentType: string | undefined): boolean =>
  contentType?.split(";")[0]?.trim().toLowerCase() === "application/json";

const safeDecode = (value: string): string | undefined => {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
};

const sendBodyFailure = (res: ServerResponse, failure: BodyReadFailure): void => {
  switch (failure.kind) {
    case "too-large":
      sendError(res, 413, "payload-too-large", "Request body is too large");
      return;
    case "malformed-json":
      sendError(res, 400, "invalid-request", "Request body is not valid JSON");
      return;
    default:
      unreachable(failure);
  }
};

const handle = (
  deps: RequestListenerDeps,
  route: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
): Listener => {
  return (req, res) => {
    route(req, res).catch((error: unknown) => {
      deps.reportError(error);
      if (!res.headersSent) sendError(res, 500, "internal-error", "Internal error");
      else res.end();
    });
  };
};

type Identify = (uid: number) => AgentIdentity | undefined;
type Peer = (socket: Socket) => Promise<{ readonly uid: number } | undefined>;

export const createAgentListener = (
  deps: RequestListenerDeps,
  peer: Peer,
  identify: Identify,
  snapshot: () => Identify,
): Server => {
  const connections = new WeakMap<
    Socket,
    Promise<{ uid: number; identity: AgentIdentity } | undefined>
  >();
  const resolveIdentity = async (socket: Socket) => {
    const bound = await connections.get(socket);
    if (!bound) return undefined;
    const current = identify(bound.uid);
    return current?.agentId === bound.identity.agentId ? current : undefined;
  };
  const claim = claimTaskForAgent(deps);
  const report = reportTaskResult(deps);
  const raise = raiseEscalation(deps);
  const add = addContext(deps);
  const respondToClaim = async (
    req: IncomingMessage,
    res: ServerResponse,
    rawTaskId: string,
  ): Promise<void> => {
    const taskId = parseTaskId(safeDecode(rawTaskId) ?? "");
    if (!taskId.ok) {
      sendError(res, 404, "not-found", "Task not found");
      return;
    }
    const raw = await readJsonBody(req);
    if (!raw.ok) {
      sendBodyFailure(res, raw.error);
      return;
    }
    const body = claimTaskBody.safeParse(raw.value);
    if (!body.success) {
      sendError(res, 400, "invalid-request", "Body must be an object");
      return;
    }
    const identity = await resolveIdentity(req.socket);
    if (!identity) {
      forbidden(res);
      return;
    }
    const result = await claim({
      organizationId: deps.organizationId,
      taskId: taskId.value,
      identity,
    });
    if (result.ok) {
      sendJson(res, 200, toWorkBoardTask(result.value));
      return;
    }
    switch (result.error.kind) {
      case "not-permitted":
        forbidden(res);
        return;
      case "not-found":
        sendError(res, 404, "not-found", "Task not found");
        return;
      case "already-claimed":
        sendError(res, 409, "already-claimed", "Task is already claimed by another agent");
        return;
      default:
        unreachable(result.error);
    }
  };

  const respondToReport = async (
    req: IncomingMessage,
    res: ServerResponse,
    rawTaskId: string,
  ): Promise<void> => {
    const taskId = parseTaskId(safeDecode(rawTaskId) ?? "");
    if (!taskId.ok) {
      sendError(res, 404, "not-found", "Task not found");
      return;
    }
    const raw = await readJsonBody(req);
    if (!raw.ok) {
      sendBodyFailure(res, raw.error);
      return;
    }
    const body = reportTaskBody.safeParse(raw.value);
    const artifact = body.success ? parseArtifactText(body.data.artifact) : undefined;
    if (!artifact?.ok) {
      sendError(res, 400, "invalid-request", "Body must be { artifact } with valid values");
      return;
    }
    const identity = await resolveIdentity(req.socket);
    if (!identity) {
      forbidden(res);
      return;
    }
    const result = await report({
      organizationId: deps.organizationId,
      taskId: taskId.value,
      identity,
      artifact: artifact.value,
    });
    if (result.ok) {
      sendJson(res, 200, toWorkBoardTask(result.value));
      return;
    }
    switch (result.error.kind) {
      case "not-permitted":
        forbidden(res);
        return;
      case "not-found":
        sendError(res, 404, "not-found", "Task not found");
        return;
      case "not-claimed":
        sendError(res, 409, "not-claimed", "Claim the task before reporting its result");
        return;
      case "claimed-by-another-agent":
        sendError(res, 409, "claimed-by-another-agent", "Task is claimed by another agent");
        return;
      case "already-completed":
        sendError(res, 409, "already-completed", "Task is already completed");
        return;
      case "abandoned":
        sendError(res, 409, "abandoned", "Task was abandoned after its agent's run ended");
        return;
      default:
        unreachable(result.error);
    }
  };

  const respondToRaise = async (
    req: IncomingMessage,
    res: ServerResponse,
    rawTaskId: string,
  ): Promise<void> => {
    const taskId = parseTaskId(safeDecode(rawTaskId) ?? "");
    if (!taskId.ok) {
      sendError(res, 404, "not-found", "Task not found");
      return;
    }
    const raw = await readJsonBody(req);
    if (!raw.ok) {
      sendBodyFailure(res, raw.error);
      return;
    }
    const body = raiseEscalationBody.safeParse(raw.value);
    if (!body.success) {
      sendError(res, 400, "invalid-request", "Body must be { question }");
      return;
    }
    const identity = await resolveIdentity(req.socket);
    if (!identity) {
      forbidden(res);
      return;
    }
    const result = await raise({
      organizationId: deps.organizationId,
      taskId: taskId.value,
      identity,
      question: body.data.question,
    });
    if (result.ok) {
      const response: RaiseEscalationResponse = { escalationId: result.value.id };
      sendJson(res, 201, response);
      return;
    }
    switch (result.error.kind) {
      case "not-permitted":
        forbidden(res);
        return;
      case "invalid-escalation-question":
        sendError(res, 400, "invalid-request", "Question is empty or too long");
        return;
      case "not-found":
        sendError(res, 404, "not-found", "Task not found");
        return;
      case "not-claimed":
        sendError(res, 409, "not-claimed", "Claim the task before escalating");
        return;
      case "claimed-by-another-agent":
        sendError(res, 409, "claimed-by-another-agent", "Task is claimed by another agent");
        return;
      case "already-completed":
        sendError(res, 409, "already-completed", "Task is already completed");
        return;
      case "abandoned":
        sendError(res, 409, "abandoned", "Task was abandoned after its agent's run ended");
        return;
      default:
        unreachable(result.error);
    }
  };

  const respondToContext = async (
    req: IncomingMessage,
    res: ServerResponse,
    rawId: string,
  ): Promise<void> => {
    const id = parseEscalationId(safeDecode(rawId) ?? "");
    if (!id.ok) {
      sendError(res, 404, "not-found", "Escalation not found");
      return;
    }
    const raw = await readJsonBody(req);
    if (!raw.ok) {
      sendBodyFailure(res, raw.error);
      return;
    }
    const body = addContextBody.safeParse(raw.value);
    if (!body.success) {
      sendError(res, 400, "invalid-request", "Body must contain a valid layer and text");
      return;
    }
    const identity = await resolveIdentity(req.socket);
    if (!identity) {
      forbidden(res);
      return;
    }
    const result = await add({
      ...body.data,
      organizationId: deps.organizationId,
      escalationId: id.value,
      identity,
    });
    if (result.ok) {
      sendJson(res, 201, toContextAddition(result.value));
      return;
    }
    switch (result.error.kind) {
      case "not-permitted":
        forbidden(res);
        return;
      case "not-found":
        sendError(res, 404, "not-found", "Escalation not found");
        return;
      case "decision-not-recorded":
        sendError(res, 409, "decision-not-recorded", "Record a decision before adding context");
        return;
      case "invalid-context-layer":
      case "invalid-context-text":
        sendError(res, 400, "invalid-request", "Invalid context layer or text");
        return;
      default:
        unreachable(result.error);
    }
  };

  const commitCode = commitTaskCode(deps);
  const pushCode = pushTaskCode(deps);
  const openPullRequest = openTaskPullRequest(deps);
  const showPullRequest = showTaskPullRequest(deps);
  const updatePullRequest = updateTaskPullRequest(deps);
  const readChecks = readTaskChecks(deps);
  const updateBranch = updateTaskBranch(deps);
  const reply = replyToTaskComment(deps);

  /** Commit, push, pull request and checks of the caller's task (ADR 0007). */
  const respondToPublish = async (
    req: IncomingMessage,
    res: ServerResponse,
    rawTaskId: string,
    action: string,
  ): Promise<void> => {
    const taskId = parseTaskId(safeDecode(rawTaskId) ?? "");
    if (!taskId.ok) {
      sendError(res, 404, "not-found", "Task not found");
      return;
    }
    const raw = await readJsonBody(req);
    if (!raw.ok) {
      sendBodyFailure(res, raw.error);
      return;
    }
    const identity = await resolveIdentity(req.socket);
    if (!identity) {
      forbidden(res);
      return;
    }
    const caller = { organizationId: deps.organizationId, taskId: taskId.value, identity };
    const invalid = (message: string) => {
      sendError(res, 400, "invalid-request", message);
    };
    let result: Result<unknown, PublishRefused>;
    if (action === "commits") {
      const body = commitBody.safeParse(raw.value);
      const message = body.success ? parseCommitMessage(body.data.message) : undefined;
      if (!body.success || !message?.ok) {
        invalid("Body must be { message, replaceUnpushed? } with a non-empty message");
        return;
      }
      const made = await commitCode({
        ...caller,
        message: message.value,
        replaceUnpushed: body.data.replaceUnpushed,
      });
      result = made.ok ? ok({ commit: made.value.commit, parent: made.value.parent }) : made;
    } else if (action === "push") {
      const pushed = await pushCode(caller);
      if (!pushed.ok) {
        sendPublishRefusal(res, pushed.error);
        return;
      }
      const done = pushed.value;
      const response: PushResponse =
        done.kind === "pushed"
          ? { state: "pushed", branch: done.branch, commit: done.commit }
          : {
              state: "awaiting-approval",
              escalationId: done.escalationId,
              commit: done.commit,
              findings: done.findings.map((finding) =>
                finding.kind === "term"
                  ? `${finding.path}:${String(finding.line)} ${finding.term}`
                  : `${finding.path} not-a-file`,
              ),
              ...(done.spentApproval === undefined ? {} : { spentApproval: done.spentApproval }),
            };
      // 202: an awaiting push is accepted, and the server pushes it once the owner approves.
      sendJson(res, response.state === "pushed" ? 201 : 202, response);
      return;
    } else if (action === "branch-update") {
      const updated = await updateBranch(caller);
      if (!updated.ok) {
        sendPublishRefusal(res, updated.error);
        return;
      }
      const done = updated.value;
      const response: BranchUpdateResponse =
        done.kind === "up-to-date"
          ? { state: "up-to-date", base: done.base }
          : {
              state: "merged",
              commit: done.commit,
              base: done.base,
              conflicts: [...done.conflicts],
            };
      sendJson(res, 200, response);
      return;
    } else if (action === "comment-replies") {
      const body = commentReplyBody.safeParse(raw.value);
      const target = body.success ? parseTarget(body.data.to) : undefined;
      const text = body.success ? parseCommentReplyText(body.data.body) : undefined;
      if (target === undefined || !text?.ok) {
        invalid(
          "Body must be { to, body } with to as thread:<id>, review:<id> or comment:<id> and a non-empty body",
        );
        return;
      }
      const replied = await reply({ ...caller, target, text: text.value });
      result = replied.ok
        ? ok({
            url: replied.value.url,
            ...(replied.value.thread === undefined ? {} : { thread: replied.value.thread }),
          } satisfies CommentReplyResponse)
        : replied;
    } else if (action === "pull-request/show") {
      result = await showPullRequest(caller);
    } else if (action === "pull-request/update") {
      const body = pullRequestUpdateBody.safeParse(raw.value);
      const title = body.success ? parsePullRequestTitle(body.data.title) : undefined;
      const text = body.success ? parsePullRequestBody(body.data.body) : undefined;
      if (!title?.ok || !text?.ok) {
        invalid("Body must be { title, body } with a one-line title");
        return;
      }
      result = await updatePullRequest({ ...caller, title: title.value, body: text.value });
    } else if (action === "pull-request") {
      const body = pullRequestBody.safeParse(raw.value);
      const title = body.success ? parsePullRequestTitle(body.data.title) : undefined;
      const text = body.success ? parsePullRequestBody(body.data.body) : undefined;
      if (!body.success || !title?.ok || !text?.ok) {
        invalid("Body must be { title, body, draft, autoMerge } with a one-line title");
        return;
      }
      result = await openPullRequest({
        ...caller,
        title: title.value,
        body: text.value,
        draft: body.data.draft,
        autoMerge: body.data.autoMerge,
      });
    } else {
      // The agent's `aiorg checks` may be killed while waiting; then stop asking GitHub.
      const left = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) left.abort();
      });
      result = await readChecks({ ...caller, stop: left.signal });
    }
    const status =
      action === "checks" || action === "pull-request/update" || action === "pull-request/show"
        ? 200
        : 201;
    if (result.ok) sendJson(res, status, result.value);
    else sendPublishRefusal(res, result.error);
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const publishMatch = PUBLISH_PATH.exec(path);
    if (req.method === "POST" && publishMatch?.[1] !== undefined && publishMatch[2] !== undefined) {
      await respondToPublish(req, res, publishMatch[1], publishMatch[2]);
      return;
    }
    const contextMatch = CONTEXT_PATH.exec(path);
    if (req.method === "POST" && contextMatch?.[1] !== undefined) {
      await respondToContext(req, res, contextMatch[1]);
      return;
    }
    const raiseMatch = RAISE_PATH.exec(path);
    if (req.method === "POST" && raiseMatch?.[1] !== undefined) {
      await respondToRaise(req, res, raiseMatch[1]);
      return;
    }
    const claimMatch = CLAIM_PATH.exec(path);
    if (req.method === "POST" && claimMatch?.[1] !== undefined) {
      await respondToClaim(req, res, claimMatch[1]);
      return;
    }
    const reportMatch = REPORT_PATH.exec(path);
    if (req.method === "POST" && reportMatch?.[1] !== undefined) {
      await respondToReport(req, res, reportMatch[1]);
      return;
    }

    sendError(res, 404, "not-found", "Not found");
  };
  const server = createServer(handle(deps, route));
  server.on("connection", (socket) => {
    // Capture active runs before the asynchronous credential lookup.
    const atConnect = snapshot();
    connections.set(
      socket,
      peer(socket)
        .then((credentials) => {
          if (!credentials || credentials.uid <= 0) return undefined;
          const { uid } = credentials;
          const identity = atConnect(uid);
          return identity ? { uid, identity } : undefined;
        })
        .catch(() => undefined),
    );
  });
  return server;
};

export const createOwnerListener = (deps: RequestListenerDeps, key: string): Listener => {
  const expected = Buffer.from("Bearer " + key);
  const accept = acceptRequest(deps);
  const answer = answerEscalation(deps);
  const list = showEscalations(deps);
  const additions = showContextAdditions(deps);
  const board = showWorkBoard(deps);
  const respondToSubmit = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const raw = await readJsonBody(req);
    if (!raw.ok) {
      sendBodyFailure(res, raw.error);
      return;
    }
    const body = submitRequestBody.safeParse(raw.value);
    if (!body.success) {
      sendError(res, 400, "invalid-request", "Body must be { text }");
      return;
    }
    const result = await accept({ organizationId: deps.organizationId, text: body.data.text });
    if (!result.ok) {
      const message =
        result.error.reason === "empty" ? "Request text is empty" : "Request text is too long";
      sendError(res, 400, "invalid-request", message);
      return;
    }
    const response: SubmitRequestResponse = { taskId: result.value.taskId };
    sendJson(res, 201, response);
  };

  const respondToDecision = async (
    req: IncomingMessage,
    res: ServerResponse,
    rawId: string,
  ): Promise<void> => {
    const id = parseEscalationId(safeDecode(rawId) ?? "");
    if (!id.ok) {
      sendError(res, 404, "not-found", "Escalation not found");
      return;
    }
    const raw = await readJsonBody(req);
    if (!raw.ok) {
      sendBodyFailure(res, raw.error);
      return;
    }
    const body = decisionRequestBody.safeParse(raw.value);
    if (!body.success) {
      sendError(
        res,
        400,
        "invalid-request",
        'Body must be { judgment, reason, push? } with push "approve" or "reject"',
      );
      return;
    }
    const { judgment, reason, push } = body.data;
    const result = await answer({
      organizationId: deps.organizationId,
      escalationId: id.value,
      judgment,
      reason,
      ...(push === undefined ? {} : { push: push === "approve" ? "approved" : "rejected" }),
    });
    if (result.ok) {
      const response: DecisionResponse = {
        ...toEscalation(result.value),
        state: "answered",
        judgment: result.value.decision.judgment,
        reason: result.value.decision.reason,
        decidedAt: result.value.decision.decidedAt.toISOString(),
        ...(result.value.push === undefined ? {} : { push: result.value.push }),
      };
      sendJson(res, 200, response);
      return;
    }
    switch (result.error.kind) {
      case "invalid-decision-judgment":
      case "invalid-decision-reason":
        sendError(res, 400, "invalid-request", "Invalid judgment or reason");
        return;
      case "push-decision-required":
        sendError(
          res,
          400,
          result.error.kind,
          'This escalation holds a push: answer with "push": "approve" or "push": "reject"',
        );
        return;
      case "no-held-push":
        sendError(res, 400, result.error.kind, "This escalation holds no push; leave out push");
        return;
      case "not-found":
        sendError(res, 404, "not-found", "Escalation not found");
        return;
      case "already-answered":
        sendError(res, 409, "already-answered", "Escalation is already answered");
        return;
      default:
        unreachable(result.error);
    }
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // A page on another site must not drive the owner's entry point: answer only to the expected
    // Host (DNS rebinding) and Origin, and require JSON on POST so browsers send a preflight.
    if (!deps.allowedHosts.includes(req.headers.host ?? "")) {
      sendError(res, 403, "forbidden", "Unexpected Host header");
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !deps.allowedHosts.some((host) => origin === `http://${host}`)) {
      sendError(res, 403, "forbidden", "Cross-origin requests are not allowed");
      return;
    }
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path.startsWith("/api/")) {
      const supplied = Buffer.from(req.headers.authorization ?? "");
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        sendError(res, 401, "unauthorized", "Owner credential required");
        return;
      }
    }
    if (req.method === "POST" && !isJson(req.headers["content-type"])) {
      sendError(res, 415, "unsupported-media-type", "Content-Type must be application/json");
      return;
    }

    if (req.method === "GET" && path === "/api/work-board") {
      const tasks = await board({ organizationId: deps.organizationId });
      const body: WorkBoardResponse = {
        tasks: tasks.map((entry) => toWorkBoardTask(entry.task, entry.lastHandoff)),
      };
      sendJson(res, 200, body);
      return;
    }
    if (req.method === "POST" && path === "/api/requests") {
      await respondToSubmit(req, res);
      return;
    }
    if (req.method === "GET" && path === "/api/escalations") {
      const items = await list({ organizationId: deps.organizationId });
      const body: EscalationsResponse = { escalations: items.map(toEscalation) };
      sendJson(res, 200, body);
      return;
    }
    if (req.method === "GET" && path === "/api/context-additions") {
      const items = await additions({ organizationId: deps.organizationId });
      const body: ContextAdditionsResponse = { contextAdditions: items.map(toContextAddition) };
      sendJson(res, 200, body);
      return;
    }

    const decisionMatch = DECISION_PATH.exec(path);
    if (req.method === "POST" && decisionMatch?.[1] !== undefined) {
      await respondToDecision(req, res, decisionMatch[1]);
      return;
    }

    if (!path.startsWith("/api/") && (req.method === "GET" || req.method === "HEAD")) {
      await serveStatic(res, deps.webRoot, path);
      return;
    }
    sendError(res, 404, "not-found", "Not found");
  };

  return handle(deps, route);
};
