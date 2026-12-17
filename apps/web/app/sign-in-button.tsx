"use client";

import { signIn } from "next-auth/react";

export function SignInButton({ label = "Sign in with Google" }: { label?: string }) {
  return (
    <button
      type="button"
      onClick={() => void signIn("google", { callbackUrl: "/" })}
      className="rounded-md bg-neutral-100 px-4 py-2 text-sm font-medium text-neutral-900 hover:bg-white"
    >
      {label}
    </button>
  );
}
