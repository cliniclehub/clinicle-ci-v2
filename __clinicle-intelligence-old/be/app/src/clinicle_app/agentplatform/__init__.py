"""Agent platform: ports of be/ai/server/agent-platform (Slice 5 of
devops/docs/system_docs/python-backend-migration-analysis.md). Slice 5a runs the SQL guard in shadow (`sql`); Slice 5c
compares the authorizer, configuration hash, Access Map view and discovery fingerprint with the Node server's in shadow
(`grants`); Slice 5e prepares the writer RPC's and the ticks' end and the host questions; Slice 5f ports the semantic
layer and its two LangGraph workflows (`semantic`, not served). The rest of Slice 5 moves the platform."""
