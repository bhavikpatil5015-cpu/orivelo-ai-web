import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { shouldUseAgentToolLoop } from "../src/server/agent-loop.ts";
import {
  decryptSecret,
  encryptSecret,
  rotateEncryptedSecret,
  setVaultKeyForTests,
} from "../src/server/vault.ts";
import {
  beginOAuthPkceFlow,
  consumeAndExchangeOAuthCode,
  createInMemoryOAuthTestRepo,
  refreshOAuthAccessToken,
  setOAuthRepositoryForTests,
} from "../src/server/oauth-store.ts";
import {
  deleteOwnedArtifact,
  getOwnedArtifact,
  resetGovernanceStoreForTests,
  saveGeneratedArtifact,
} from "../src/server/tool-governance-store.ts";
import { parseAttachment } from "../src/server/file-parser.ts";

test("shouldUseAgentToolLoop routes built-in tools independently without penalizing simple chats", () => {
  // Simple Assistant & Agent prompts bypass tool loop (fast path)
  assert.equal(
    shouldUseAgentToolLoop({
      kind: "assistant",
      prompt: "Explain React hooks briefly",
      structured: false,
      hasExternalTools: true,
      hasFiles: false,
    }),
    false,
  );
  assert.equal(
    shouldUseAgentToolLoop({
      kind: "agent",
      prompt: "Hello, how are you?",
      structured: false,
      hasExternalTools: false,
      hasFiles: false,
    }),
    false,
  );
  // Built-in static code analysis engages loop with NO MCP/plugins
  assert.equal(
    shouldUseAgentToolLoop({
      kind: "agent",
      prompt: "Audit this code for security bugs:\n```ts\neval(x)\n```",
      structured: false,
      hasExternalTools: false,
      hasFiles: false,
    }),
    true,
  );
  // Built-in downloadable report generation engages loop with NO MCP/plugins
  assert.equal(
    shouldUseAgentToolLoop({
      kind: "agent",
      prompt: "Generate a downloadable CSV report of Q1 metrics",
      structured: false,
      hasExternalTools: false,
      hasFiles: false,
    }),
    true,
  );
  // Built-in document compare engages loop with NO MCP/plugins
  assert.equal(
    shouldUseAgentToolLoop({
      kind: "agent",
      prompt: "Compare these two attached specs",
      structured: false,
      hasExternalTools: false,
      hasFiles: true,
    }),
    true,
  );
  // Built-in memory save/recall engages loop with NO MCP/plugins
  assert.equal(
    shouldUseAgentToolLoop({
      kind: "agent",
      prompt: "Remember that I prefer strict TypeScript examples",
      structured: false,
      hasExternalTools: false,
      hasFiles: false,
    }),
    true,
  );
  // External tools engage loop automatically in Agent mode
  assert.equal(
    shouldUseAgentToolLoop({
      kind: "agent",
      prompt: "Check open items",
      structured: false,
      hasExternalTools: true,
      hasFiles: false,
    }),
    true,
  );
});

test("vault supports zero-downtime key rotation via previous master key fallback", async () => {
  const ctx = { userId: "u-rot", purpose: "plugin_auth", recordId: "p-1" };
  setVaultKeyForTests("old-master-key-material-32-bytes!");
  const oldEnv = await encryptSecret("tok-rotate-me-999", ctx);

  // Switch primary key, keep old as previous
  setVaultKeyForTests("new-master-key-material-32-bytes!", "old-master-key-material-32-bytes!");
  assert.equal(await decryptSecret(oldEnv, ctx), "tok-rotate-me-999");

  const reencrypted = await rotateEncryptedSecret(oldEnv, ctx);
  assert.notEqual(reencrypted, oldEnv);

  // After dropping old key, re-encrypted ciphertext still decrypts with new key, old fails
  setVaultKeyForTests("new-master-key-material-32-bytes!", null);
  assert.equal(await decryptSecret(reencrypted, ctx), "tok-rotate-me-999");
  await assert.rejects(decryptSecret(oldEnv, ctx), /decryption failed/i);
  setVaultKeyForTests(null);
});

test("OAuth 2.0 PKCE enforces state ownership, single-use exchange, refresh, and redirect blocking", async () => {
  setVaultKeyForTests("oauth-test-master-key-32-bytes!!");
  const testRepo = createInMemoryOAuthTestRepo();
  setOAuthRepositoryForTests(testRepo);
  try {
    const started = await beginOAuthPkceFlow({
      userId: "user-a",
      targetType: "plugin",
      targetId: "tracker",
      authorizationUrl: "https://auth.example.com/authorize",
      tokenUrl: "https://auth.example.com/token",
      clientId: "cid-123",
      clientSecret: "csec-xyz",
      redirectUri: "https://app.example.com/api/oauth/callback",
      scopes: ["read", "write"],
    });
    assert.ok(started.authorizationUrl.includes("code_challenge_method=S256"));
    assert.ok(started.authorizationUrl.includes(`state=${encodeURIComponent(started.state)}`));

    // Cross-user attempt rejected
    await assert.rejects(
      consumeAndExchangeOAuthCode({
        userId: "user-b",
        state: started.state,
        code: "auth-code-1",
      }),
      /ownership mismatch/i,
    );

    // Real exchange with PKCE code_verifier
    const mockFetch = async (_url, init) => {
      const form = new URLSearchParams(String(init?.body ?? ""));
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("code"), "auth-code-1");
      assert.ok((form.get("code_verifier") ?? "").length >= 32);
      assert.equal(form.get("client_secret"), "csec-xyz");
      return Response.json({
        access_token: "acc-1",
        refresh_token: "ref-1",
        token_type: "Bearer",
        expires_in: 3600,
      });
    };
    const exchanged = await consumeAndExchangeOAuthCode({
      userId: "user-a",
      state: started.state,
      code: "auth-code-1",
      fetchImpl: mockFetch,
    });
    assert.equal(exchanged.tokens.accessToken, "acc-1");
    assert.equal(exchanged.tokens.refreshToken, "ref-1");
    assert.ok(exchanged.tokens.expiresAt);

    // Single-use replay rejected
    await assert.rejects(
      consumeAndExchangeOAuthCode({
        userId: "user-a",
        state: started.state,
        code: "auth-code-1",
        fetchImpl: mockFetch,
      }),
      /already been used|invalid or expired/i,
    );

    // Refresh token flow
    const refreshed = await refreshOAuthAccessToken({
      tokenUrl: "https://auth.example.com/token",
      clientId: "cid-123",
      refreshToken: "ref-1",
      fetchImpl: async () =>
        Response.json({ access_token: "acc-2", expires_in: 1800 }),
    });
    assert.equal(refreshed.accessToken, "acc-2");
    assert.equal(refreshed.refreshToken, "ref-1");

    // Redirect blocked
    await assert.rejects(
      refreshOAuthAccessToken({
        tokenUrl: "https://auth.example.com/token",
        clientId: "cid-123",
        refreshToken: "ref-1",
        fetchImpl: async () =>
          new Response(null, { status: 302, headers: { Location: "https://evil.example.com" } }),
      }),
      /redirects are blocked/i,
    );
  } finally {
    setOAuthRepositoryForTests(null);
    setVaultKeyForTests(null);
  }
});

test("artifact owner deletion, honest image metadata disclosure, and approval card wiring", async () => {
  resetGovernanceStoreForTests();
  const art = await saveGeneratedArtifact("u1", {
    name: "notes.md",
    mimeType: "text/markdown; charset=utf-8",
    contentText: "# Notes",
  });
  assert.equal(await deleteOwnedArtifact("u2", art.id), false);
  assert.ok(await getOwnedArtifact("u1", art.id));
  assert.equal(await deleteOwnedArtifact("u1", art.id), true);
  assert.equal(await getOwnedArtifact("u1", art.id), null);

  // Image validation must explicitly disclose it is NOT visual understanding
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const parsedImg = await parseAttachment("diagram.png", png);
  assert.equal(parsedImg.metadata.visualAnalysisPerformed, false);
  assert.ok(/not visual understanding/i.test(parsedImg.text));

  // Verify UI wires inline approval card & lifecycle panel
  const msgSrc = readFileSync("src/components/workspace/messages.tsx", "utf8");
  assert.ok(msgSrc.includes("orivelo-approval"));
  assert.ok(msgSrc.includes("AgentApprovalCard"));
  assert.ok(msgSrc.includes("progress?.plan"));
});
