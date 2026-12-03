import "server-only";
// ONE Postmark sender (F4-1 B4, T4) for the return lifecycle. Two older axios
// copies remain for callers outside it: shipping.ts `resendReturnLabel` (the
// operator's re-send script) and selfReturnEmails.ts (the SELF sweep's
// reminder, the ops panel's rejection) — they move when those callers do.
//
// It classifies instead of answering a status code, and it always stamps
// `Metadata` {submission_id, effect_id}: Postmark's 200 is not proof of
// delivery (memory: postmark-accepts-and-discards), so the person resolving
// an `unknown` notify needs to find the message by its metadata. The
// MessageID of an accepted message is the effect's external id.
//
// NOT "use server": it sends our email to whatever address it is given.
import axios from "axios";
import { classifyTransportError } from "@/lib/lifecycle/providers/common";
import { postmarkEnv, ServiceNotConfigured } from "./serviceEnv";

const POSTMARK_API_URL = "https://api.postmarkapp.com/email";
const TIMEOUT_MS = 30_000;

export type PostmarkAttachment = { Name: string; Content: string; ContentType: string; ContentID?: string };

export type PostmarkMessage = {
  to: string;
  subject: string;
  htmlBody: string;
  /** The builders in lib/emails.ts set both; sent exactly as they build them. */
  from?: string;
  textBody?: string;
  attachments?: PostmarkAttachment[];
  metadata: { submission_id: string; effect_id: string } | { registration_id: string; effect_id: string };
  tag?: string;
};

export type PostmarkResult =
  | { kind: "accepted"; messageId: string }
  | { kind: "refused"; code: number; message: string }
  | { kind: "not-sent"; reason: string }
  | { kind: "ambiguous"; reason: string };

/** Postmark's answer: HTTP 200 + ErrorCode 0 is accepted; an ErrorCode is a refusal. */
export function classifyPostmark(status: number, data: any): PostmarkResult {
  if (status >= 500) return { kind: "ambiguous", reason: `Postmark ${status}` };
  // Rate limited: refused before acceptance, safe to send again.
  if (status === 429) return { kind: "not-sent", reason: "Postmark 429 (rate limited)" };
  if (!data || typeof data !== "object") return { kind: "ambiguous", reason: `Postmark ${status}: unreadable body` };
  const code = typeof data.ErrorCode === "number" ? data.ErrorCode : null;
  if (status === 200 && code === 0) {
    if (typeof data.MessageID === "string" && data.MessageID) return { kind: "accepted", messageId: data.MessageID };
    return { kind: "ambiguous", reason: "Postmark 200 with no MessageID" };
  }
  if (code !== null && code !== 0) return { kind: "refused", code, message: String(data.Message ?? "") };
  if (status >= 400) return { kind: "refused", code: status, message: String(data.Message ?? JSON.stringify(data)) };
  return { kind: "ambiguous", reason: `Postmark ${status}: ${JSON.stringify(data).slice(0, 300)}` };
}

export async function sendPostmark(message: PostmarkMessage): Promise<PostmarkResult> {
  let token: string;
  try {
    token = postmarkEnv().serverToken;
  } catch (error) {
    if (error instanceof ServiceNotConfigured) return { kind: "not-sent", reason: error.message };
    throw error;
  }
  const body = {
    ...(message.from ? { From: message.from } : {}),
    To: message.to,
    Subject: message.subject,
    ...(message.textBody !== undefined ? { TextBody: message.textBody } : {}),
    HtmlBody: message.htmlBody,
    MessageStream: "outbound",
    ...(message.attachments?.length ? { Attachments: message.attachments } : {}),
    ...(message.tag ? { Tag: message.tag } : {}),
    Metadata: message.metadata,
  };
  try {
    const res = await axios.post(POSTMARK_API_URL, body, {
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Postmark-Server-Token": token },
      timeout: TIMEOUT_MS,
      validateStatus: () => true,
    });
    return classifyPostmark(res.status, res.data);
  } catch (error) {
    return classifyTransportError(error);
  }
}
