/**
 * The scenario contract as musher's code uses it: the generated messages and service (`gen/`, `bun run proto:gen` from
 * `proto/musher/scenario/v1/scenario.proto`), the method names, the session's messages (`RunRequestInit` musher sends, `RunResponse` it gets), the
 * error reasons. A google.protobuf.Struct (an answer's schema, an answer) is plain JSON (`JsonObject`) in the generated
 * code. The rest of `scenario/` imports from here, not from `gen/`.
 */

import type { JsonObject, MessageInitShape } from '@bufbuild/protobuf';
import {
  ErrorReason,
  ErrorReasonSchema,
  ScenarioService,
  type OpenSchema,
  type RunRequestSchema,
} from './gen/musher/scenario/v1/scenario_pb.ts';

export type { JsonObject } from '@bufbuild/protobuf';
export { ErrorInfoSchema } from './gen/google/rpc/error_details_pb.ts';
export type * from './gen/musher/scenario/v1/scenario_pb.ts';
export {
  ActionResultSchema,
  AskResultSchema,
  CheckpointSchema,
  Comment,
  RunResponseSchema,
  Effort,
  FieldType,
  Level,
  NodeMark,
  OpenSchema,
  Provider,
  DescribeResponseSchema,
  RuntimeEnvironmentSchema,
  StageMark,
  Status,
  RunRequestSchema,
} from './gen/musher/scenario/v1/scenario_pb.ts';
export { ErrorReason, ScenarioService };

/** google.rpc.ErrorInfo.domain of the scenario's errors. */
export const ERROR_DOMAIN = 'musher.scenario.v1';

/** ErrorInfo.reason: an ErrorReason value's name. */
export function reasonName(reason: ErrorReason): string {
  return ErrorReasonSchema.value[reason]?.name ?? reason.toString();
}

/** `describe` (unary) and `run` (the session's stream). */
export type Method = keyof typeof ScenarioService.method;
/** A message of the session musher sends, as a plain object. */
export type RunRequestInit = MessageInitShape<typeof RunRequestSchema>;
/** The session's first message. */
export type OpenInit = MessageInitShape<typeof OpenSchema>;
/** The run's settings, as the scenario process gets them in MUSHER_SCENARIO_CONFIG_DIR, _STATE_DIR, _DRY_RUN, _PARAMS. */
export interface ScenarioSettings {
  config_dir: string; // musher.yaml's directory: the scenario may keep its files next to it
  state_dir: string;
  dry_run: boolean;
  params: JsonObject; // musher.yaml's params with --set over them
}
