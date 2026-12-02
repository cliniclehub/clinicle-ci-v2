"""Ports of be/ai/server/agent-platform/semantic (Slice 5 step f): the run index, the roles, the registry, questions
and answers, interpretation, ambiguity detection, the readiness gate, the knowledge index's keyword path, and the two
LangGraph workflows with their checkpoint saver. Not served: nothing outside this package imports it
(tests/unit/test_semantic_layer.py holds that), so it runs only against the scratch databases its tests make. Node
writes the platform's store until Slice 5g; the service that wires these together (service.ts) is not ported.

`checkpoint`, `analytics_graph` and `onboarding_graph` need the `semantic` extra (LangGraph); the rest do not.

What the app does not have yet is injected, never defaulted: the audit sink (audit.ts is not ported), the held-secret
scrub, which is the Node server's (held values never leave Node), and the SQL connections, discovery, profiling, the
metadata agent, the analytics engine and the models."""
