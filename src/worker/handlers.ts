import { z } from "zod";
import type { JsonValue } from "../jobs/types.ts";

export type JobHandler = (payload: JsonValue) => void | Promise<void>;

const logPayloadSchema = z.object({ message: z.string() }).strict();

export const jobHandlers: ReadonlyMap<string, JobHandler> = new Map([
  [
    "log",
    (payload) => {
      const parsed = logPayloadSchema.parse(payload);
      console.log(parsed.message);
    },
  ],
]);
