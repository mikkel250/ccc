import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "@google/genai";
import { CliProviderError } from "../app/api/lib/cli-provider";
import { knownErrorClass, RateLimitError, ServiceError } from "../app/api/lib/errors";

describe("RateLimitError", () => {
  it("constructor propagates message", () => {
    const error = new RateLimitError("Too many requests. Please wait.");
    assert.equal(error.message, "Too many requests. Please wait.");
  });

  it("instanceof RateLimitError is true", () => {
    const error = new RateLimitError("burst exceeded");
    assert.equal(error instanceof RateLimitError, true);
    assert.equal(error instanceof Error, true);
  });
});

describe("ServiceError", () => {
  it("instanceof ServiceError is true", () => {
    const error = new ServiceError("Knowledge base file experience.md is missing or unreadable");
    assert.equal(error instanceof ServiceError, true);
    assert.equal(error instanceof Error, true);
  });

  it("preserves message through Error prototype chain", () => {
    const message = "Knowledge base file skills.md is missing or unreadable";
    const error = new ServiceError(message);
    assert.equal(error.message, message);
    assert.equal(Object.getPrototypeOf(error), ServiceError.prototype);
  });

  it("preserves cause when passed via options", () => {
    const original = new Error("Connection refused");
    const error = new ServiceError("Rate limit service unavailable", { cause: original });
    assert.equal(error.cause, original);
  });

  it("leaves cause undefined when no options are passed", () => {
    const error = new ServiceError("Knowledge base file experience.md is empty");
    assert.equal(error.cause, undefined);
  });
});

describe("knownErrorClass", () => {
  const MARKER = "InventedPrivateClient7731";

  it("names the classes this code and its SDKs throw", () => {
    const named: [unknown, string][] = [
      [new Error("x"), "Error"],
      [new TypeError("x"), "TypeError"],
      [new RangeError("x"), "RangeError"],
      [new SyntaxError("x"), "SyntaxError"],
      [new AggregateError([], "x"), "AggregateError"],
      [new DOMException("x", "AbortError"), "AbortError"],
      [new DOMException("x", "TimeoutError"), "TimeoutError"],
      [new ApiError({ message: "x", status: 400 }), "ApiError"],
      [new RateLimitError("x"), "RateLimitError"],
      [new ServiceError("x"), "ServiceError"],
      [new CliProviderError("failed", "x"), "CliProviderError"],
    ];
    for (const [error, expected] of named) assert.equal(knownErrorClass(error), expected);
  });

  it("is the word other for every name that is not on the list, however it is shaped", () => {
    class InventedPrivateClient7731 extends Error {}
    const unreadable = Object.defineProperty(new Error("x"), "name", {
      get: () => {
        throw new Error(MARKER);
      },
    });
    const hostile: unknown[] = [
      Object.assign(new Error("x"), { name: MARKER }),
      Object.assign(new Error("x"), { name: `Error ${MARKER}` }),
      Object.assign(new Error("x"), { name: "error" }),
      Object.assign(new Error("x"), { name: "TypeError " }),
      Object.assign(new Error("x"), { name: "" }),
      Object.assign(new Error("x"), { name: 7731 }),
      Object.assign(new Error("x"), { name: { toString: () => MARKER } }),
      Object.assign(new Error("x"), { name: ["TypeError"] }),
      Object.assign(new InventedPrivateClient7731("x"), { name: InventedPrivateClient7731.name }),
      new DOMException("x", MARKER),
      unreadable,
    ];
    for (const error of hostile) assert.equal(knownErrorClass(error), "other");
  });

  it("is the kind of value for a thrown value that is no Error, never its text", () => {
    assert.equal(knownErrorClass(MARKER), "string");
    assert.equal(knownErrorClass(7731), "number");
    assert.equal(knownErrorClass({ name: MARKER, message: MARKER }), "object");
    assert.equal(knownErrorClass(null), "object");
    assert.equal(knownErrorClass(undefined), "undefined");
  });
});
