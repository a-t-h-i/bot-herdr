# research: what I know about this project

## Facts
- Claude Code hooks: only exit 2 blocks. PreToolUse exit 2 blocks before permission rules; PostToolUse cannot block; Stop exit 2 keeps the agent working; other non-zero exits are non-blocking; there is no BeforeDone event (code.claude.com/docs/en/hooks, read 2026-12-12).
- Claude Code permissions run deny, then ask, then allow; a hook's allow never bypasses deny; a Read deny on a file does not stop a Bash command reading it. Its sandbox is opt-in, off by default, and Anthropic calls it not a security boundary (code.claude.com/docs/en/permissions and /sandboxing, read 2026-12-12).
- Gemini CLI and Qwen Code hooks also block only on exit 2; Antigravity CLI replaced Gemini CLI on 2026-06-18 for unpaid-tier and Google One users (geminicli.com docs updated 2026-12-09; qwenlm.github.io/qwen-code-docs updated 2026-11-13).
- Claude Code deny rules block in every permission mode, bypassPermissions included; claude.ai connectors load by default and are turned off with disableClaudeAiConnectors: true in any settings scope; --strict-mcp-config loads only --mcp-config servers (code.claude.com/docs/en/permission-modes and /mcp, read 2026-12-12).
- Claude Code prompt cache: a resumed conversation keeps the system prompt it started with; the TTL is set by CLAUDE_CODE_PROMPT_CACHE_TTL=1h or the promptCacheTtl setting (no CLI flag); subscriptions default to 1 hour, API keys to 5 minutes (code.claude.com/docs/en/prompt-caching and /env-vars, read 2026-12-12).

## Standards
- ACP has no session/set_model any more: OpenCode, Gemini CLI, Qwen Code and Antigravity all take the model via session/set_config_option with {configId: "model", value: <id>} (agentclientprotocol.com docs, Oct 2026).

## Decisions

## History
