export interface SuccessV1<Value> {
  readonly ok: true;
  readonly value: Value;
  readonly error?: never;
}

export interface FailureV1<ErrorValue> {
  readonly ok: false;
  readonly error: ErrorValue;
  readonly value?: never;
}

/** Success and failure are deliberately disjoint under exact optional types. */
export type ResultV1<Value, ErrorValue> = SuccessV1<Value> | FailureV1<ErrorValue>;
