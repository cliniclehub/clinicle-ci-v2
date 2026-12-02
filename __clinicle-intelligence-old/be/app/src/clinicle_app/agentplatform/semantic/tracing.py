"""LangSmith tracing off, in the library itself, for whatever imports LangGraph (DECISIONS 84). The package
`clinicle_app` has already dropped every LANGSMITH_ and LANGCHAIN_ variable; this global setting also wins over one set
afterwards. Every module here that imports LangGraph imports this one first."""

import langsmith

langsmith.configure(enabled=False)
