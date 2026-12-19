import { describe, expect, it } from "vitest";
import { g8ContinuationNext } from "./production-authority.js";

const ticket = {
  approvalId: "apr-0123456789abcdef0123", allowOverage: false, jobId: null as string | null,
  requestHash: "a".repeat(64),
};
const next = (status: string) => g8ContinuationNext({ ...ticket, status } as never);

describe("G8 continuation next step", () => {
  it("routes an absent ticket to a fresh qualification, not a re-opened prompt gate", () => {
    expect(g8ContinuationNext(null)).toEqual({ action: "qualify", reason: "no_ticket" });
  });
  it("waits for the existing approval; does not create another one", () => {
    expect(next("pending")).toEqual({ action: "await_approval", approvalId: ticket.approvalId });
  });
  it("continues with the same approval id and the original overage flag after approval", () => {
    expect(next("approved")).toEqual({ action: "retry_submit", g8ApprovalId: ticket.approvalId,
      allowOverage: ticket.allowOverage });
  });
  it("polls a submitted job and reconciles an unknown outcome without resubmitting", () => {
    expect(next("submitted")).toEqual({ action: "poll", jobId: ticket.jobId });
    expect(next("outcome_unknown")).toEqual({ action: "reconcile", jobId: ticket.jobId,
      requestHash: ticket.requestHash });
  });
  it("stops on a consumed approval rather than reusing or renewing it", () => {
    expect(next("consumed")).toMatchObject({ action: "stop", code: "G8_APPROVAL_CONSUMED" });
  });
  it.each(["expired", "stale", "rejected"] as const)("asks for a current-source qualification when %s", status => {
    expect(next(status)).toEqual({ action: "qualify", reason: status });
  });
});
