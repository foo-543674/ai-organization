import { useState, type SyntheticEvent } from "react";
import {
  DECISION_JUDGMENT_MAX_LENGTH,
  DECISION_REASON_MAX_LENGTH,
  type Escalation,
} from "../src/contract/escalations";
import type { ApiClient } from "./api-client";

type Answer = ApiClient["answerEscalation"];
type Submission =
  | { readonly status: "ready" }
  | { readonly status: "sending" }
  | { readonly status: "failed"; readonly message: string };

const DecisionForm = ({ id, answer }: { readonly id: string; readonly answer: Answer }) => {
  const [judgment, setJudgment] = useState("");
  const [reason, setReason] = useState("");
  const [submission, setSubmission] = useState<Submission>({ status: "ready" });

  const submit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmission({ status: "sending" });
    const result = await answer(id, { judgment, reason });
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
        <button type="submit">答える</button>
        {submission.status === "failed" && <p role="alert">{submission.message}</p>}
      </fieldset>
    </form>
  );
};

const Question = ({ item }: { readonly item: Escalation }) => (
  <>
    <p>依頼: {item.taskRequest}</p>
    <p>{item.raisedBy} から</p>
    <strong>判断が要ること: {item.question}</strong>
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
            <DecisionForm id={item.id} answer={answer} />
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
