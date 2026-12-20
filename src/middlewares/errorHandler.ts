import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { MulterError } from "multer";
import { AppError } from "../shared/errors/AppError.js";
import { env } from "../config/env.js";

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      success: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed",
        details: err.flatten().fieldErrors,
      },
    });
    return;
  }

  if (err instanceof MulterError) {
    const isTooLarge = err.code === "LIMIT_FILE_SIZE";
    res.status(isTooLarge ? 413 : 400).json({
      success: false,
      error: {
        code: isTooLarge ? "FILE_TOO_LARGE" : "UPLOAD_ERROR",
        message: isTooLarge
          ? "Image must be smaller than 2MB"
          : "Invalid file upload",
      },
    });
    return;
  }

  // Body-parser syntax errors and oversized payloads
  const maybeHttpError = err as { status?: number; type?: string } | null;
  if (maybeHttpError?.type === "entity.too.large" || maybeHttpError?.status === 413) {
    res.status(413).json({
      success: false,
      error: { code: "PAYLOAD_TOO_LARGE", message: "Request payload is too large" },
    });
    return;
  }
  if (
    err instanceof SyntaxError ||
    maybeHttpError?.type === "entity.parse.failed" ||
    maybeHttpError?.status === 400
  ) {
    res.status(400).json({
      success: false,
      error: { code: "INVALID_JSON", message: "Malformed JSON request body" },
    });
    return;
  }

  const message =
    env.NODE_ENV === "development" && err instanceof Error
      ? err.message
      : "An unexpected server error occurred";

  res.status(500).json({
    success: false,
    error: {
      code: "INTERNAL_SERVER_ERROR",
      message,
    },
  });
}
