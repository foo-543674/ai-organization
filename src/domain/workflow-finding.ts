/** What in a changed workflow or action file may reach the Organization's secrets. */
export type WorkflowTerm =
  | "secrets"
  | "id-token"
  | "environment"
  /** `write` or `write-all`, as `permissions` grant them. */
  | "write"
  /** A YAML escape, tag or directive, which could spell any of the above without writing it. */
  | "yaml-escape"
  /** Text that is not UTF-8 (a NUL, or bytes that do not decode): it cannot be read as written. */
  | "encoding";

/**
 * Why a push needs the owner's approval: a line of a changed workflow or action file, as it is at
 * the pushed head, or such a path that is not a plain file (a symlink or a submodule).
 */
export type WorkflowFinding =
  | {
      readonly kind: "term";
      readonly path: string;
      /** 1-based. */
      readonly line: number;
      readonly term: WorkflowTerm;
      /** The line, trimmed and shortened. Workflows hold no secret values, only their names. */
      readonly text: string;
    }
  | { readonly kind: "not-a-file"; readonly path: string };
