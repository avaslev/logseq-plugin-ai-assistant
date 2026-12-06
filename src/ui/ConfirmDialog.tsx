import React from "react";
import type { ConfirmRequest } from "../confirm";
import {
  CONFIRM_CANCEL_LABEL,
  CONFIRM_CONFIRM_LABEL,
} from "../strings";

interface ConfirmDialogProps {
  request: ConfirmRequest;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmDialog({
  request,
  onCancel,
  onConfirm,
}: ConfirmDialogProps) {
  return (
    <div
      className="absolute inset-0 z-20 flex items-center justify-center p-3"
      style={{ backgroundColor: "rgba(0, 0, 0, 0.45)" }}
    >
      <div
        className="w-full max-w-[420px] rounded-lg p-4 shadow-xl"
        style={{
          backgroundColor:
            "var(--ls-secondary-background-color, #1f2937)",
          border: "1px solid var(--ls-border-color, #374151)",
        }}
      >
        <div
          className="text-base font-medium"
          style={{ color: "var(--ls-primary-text-color, #e5e7eb)" }}
        >
          {request.title}
        </div>
        {request.description ? (
          <div
            className="mt-2 break-words text-sm"
            style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
          >
            {request.description}
          </div>
        ) : null}
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            className="rounded-md px-3 py-1.5 text-sm hover:opacity-90"
            style={{
              border: "1px solid var(--ls-border-color, #374151)",
              color: "var(--ls-primary-text-color, #e5e7eb)",
            }}
            onClick={onCancel}
          >
            {request.cancelLabel ?? CONFIRM_CANCEL_LABEL}
          </button>
          <button
            type="button"
            autoFocus
            className="rounded-md px-3 py-1.5 text-sm hover:opacity-90"
            style={
              request.danger
                ? {
                    backgroundColor: "var(--ls-error-color, #ef4444)",
                    color: "#ffffff",
                  }
                : {
                    backgroundColor:
                      "var(--ls-primary-accent-color, #6366f1)",
                    color: "#ffffff",
                  }
            }
            onClick={onConfirm}
          >
            {request.confirmLabel ?? CONFIRM_CONFIRM_LABEL}
          </button>
        </div>
      </div>
    </div>
  );
}
