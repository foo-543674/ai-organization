import type { ContextAddition } from "../src/contract/context-additions";

const layers = {
  "one-off": "今回だけの判断",
  "universal-way-of-thinking": "普遍の考え方・振る舞い",
  "situational-way-of-thinking": "場面で使い分ける考え方",
  "purpose-context": "目的の文脈",
};
const owners = { task: "この Task", organization: "組織", owner: "オーナー" };

const addedLines = (appended: string): string =>
  appended
    .replace(/(?:\r\n|[\r\n])$/, "")
    .split(/\r\n|[\r\n]/)
    .map((line) => (line === "" ? "+" : `+ ${line}`))
    .join("\n");

const Placement = ({ item }: { readonly item: ContextAddition }) => {
  switch (item.placement) {
    case "kept-with-task":
      return <p>この Task の中だけで使います (リポジトリには書きません)</p>;
    case "applied":
      return (
        <>
          <p>組織のコンテキストに反映しました</p>
          <code>{item.location}</code>
        </>
      );
    case "awaiting-owner-review":
      return (
        <>
          <p>オーナーのリポジトリへの push の前で止まっています。差分を確かめてください</p>
          <code>{item.location}</code>
          <pre>{addedLines(item.appended)}</pre>
        </>
      );
  }
};

export const ContextAdditionList = ({ items }: { readonly items: readonly ContextAddition[] }) => (
  <ul>
    {items.map((item) => (
      <li key={item.id}>
        <strong>{layers[item.layer]}</strong>
        <p>持ち主: {owners[item.owner]}</p>
        <Placement item={item} />
      </li>
    ))}
  </ul>
);
