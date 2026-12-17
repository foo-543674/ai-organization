import { useRef, useState, type SyntheticEvent } from "react";
import {
  DECISION_JUDGMENT_MAX_LENGTH,
  DECISION_REASON_MAX_LENGTH,
  type DecisionRequestBody,
  type Escalation,
  type PushHold,
  type WorkflowFinding,
} from "../src/contract/escalations";
import type { ApiClient } from "./api-client";

type Answer = ApiClient["answerEscalation"];
type PushChoice = NonNullable<DecisionRequestBody["push"]>;
type Submission =
  | { readonly status: "ready" }
  | { readonly status: "sending" }
  | { readonly status: "failed"; readonly message: string };

/**
 * The owner's answer. An escalation that holds a push (ADR 0007) is answered by approving or
 * rejecting the push, with the judgment and reason as for any other answer.
 */
const DecisionForm = ({
  id,
  holdsPush,
  answer,
}: {
  readonly id: string;
  readonly holdsPush: boolean;
  readonly answer: Answer;
}) => {
  const [judgment, setJudgment] = useState("");
  const [reason, setReason] = useState("");
  const [submission, setSubmission] = useState<Submission>({ status: "ready" });
  // Set by the button that submits the form (its click runs before the submit).
  const choice = useRef<PushChoice | undefined>(undefined);

  const submit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    const push = choice.current;
    if (holdsPush && push === undefined) return;
    setSubmission({ status: "sending" });
    const result = await answer(id, {
      judgment,
      reason,
      ...(holdsPush && push !== undefined ? { push } : {}),
    });
    if (!result.ok) setSubmission({ status: "failed", message: result.message });
  };

  return (
    <form onSubmit={(event) => void submit(event)}>
      <fieldset disabled={submission.status === "sending"}>
        <label>
          判断
          <textarea
            required
            maxLength={DECISION_JUDGMENT_MAX_LENGTH}
            value={judgment}
            onChange={(event) => {
              setJudgment(event.target.value);
            }}
          />
        </label>
        <label>
          理由
          <textarea
            required
            maxLength={DECISION_REASON_MAX_LENGTH}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
            }}
          />
        </label>
        {holdsPush ? (
          <>
            <button
              type="submit"
              onClick={() => {
                choice.current = "approve";
              }}
            >
              push を承認
            </button>
            <button
              type="submit"
              onClick={() => {
                choice.current = "reject";
              }}
            >
              push を却下
            </button>
          </>
        ) : (
          <button type="submit">答える</button>
        )}
        {submission.status === "failed" && <p role="alert">{submission.message}</p>}
      </fieldset>
    </form>
  );
};

const TERM_LABELS: Record<Extract<WorkflowFinding, { kind: "term" }>["term"], string> = {
  secrets: "secrets",
  "id-token": "id-token",
  environment: "environment",
  write: "write",
  "yaml-escape": "YAML のエスケープ・タグ",
  encoding: "UTF-8 でない中身",
};

const Finding = ({ finding }: { readonly finding: WorkflowFinding }) =>
  finding.kind === "term" ? (
    <li>
      <code>
        {finding.path}:{String(finding.line)}
      </code>{" "}
      {TERM_LABELS[finding.term]} | <code>{finding.text}</code>
    </li>
  ) : (
    <li>
      <code>{finding.path}</code> シンボリックリンクかサブモジュール (中身を読めない)
    </li>
  );

const holdOutcome = (hold: PushHold): string | undefined => {
  switch (hold.state) {
    case "awaiting":
      return undefined;
    case "rejected":
      return "push を却下しました";
    case "approved":
      switch (hold.push.kind) {
        case "pushed":
          return "push を承認し、push しました";
        case "changed":
          return "push を承認しましたが、遂行役のコミットが変わっていたので push していません (遂行役の次の push で聞き直します)";
        case "not-pushed":
          return hold.push.failure === undefined
            ? "push を承認しました (まだ push していません)"
            : `push を承認しましたが、push に失敗しました (遂行役の次の push でやり直します): ${hold.push.failure}`;
      }
  }
};

/** The push the escalation holds: the commits and what in them made the push wait. */
const HeldPush = ({ hold }: { readonly hold: PushHold }) => {
  const outcome = holdOutcome(hold);
  const rest = hold.findingCount - hold.findings.length;
  return (
    <section aria-label="止めた push">
      <dl>
        <dt>コミット</dt>
        <dd>
          <code>{hold.head}</code>
        </dd>
        <dt>直前の公開コミット</dt>
        <dd>
          <code>{hold.base}</code>
        </dd>
      </dl>
      <ul>
        {hold.findings.map((finding, index) => (
          <Finding key={index} finding={finding} />
        ))}
        {rest > 0 && <li>ほか {String(rest)} 件</li>}
      </ul>
      {outcome !== undefined && <p>{outcome}</p>}
    </section>
  );
};

const Question = ({ item }: { readonly item: Escalation }) => (
  <>
    <p>依頼: {item.taskRequest}</p>
    <p>{item.raisedBy} から</p>
    <strong>判断が要ること: {item.question}</strong>
    {item.pushHold !== undefined && <HeldPush hold={item.pushHold} />}
  </>
);

export const EscalationList = ({
  items,
  answer,
}: {
  readonly items: readonly Escalation[];
  readonly answer: Answer;
}) => {
  const open = items.filter((item) => item.state === "open");
  const answered = items.filter((item) => item.state === "answered");
  return (
    <>
      {open.length === 0 && <p>未回答の要求はありません。</p>}
      <ul>
        {open.map((item) => (
          <li key={item.id}>
            <Question item={item} />
            <DecisionForm id={item.id} holdsPush={item.pushHold !== undefined} answer={answer} />
          </li>
        ))}
      </ul>
      <h3>回答済み</h3>
      <ul>
        {answered.map((item) => (
          <li key={item.id}>
            <Question item={item} />
            <dl>
              <dt>判断</dt>
              <dd>{item.judgment}</dd>
              <dt>理由</dt>
              <dd>{item.reason}</dd>
            </dl>
          </li>
        ))}
      </ul>
    </>
  );
};
