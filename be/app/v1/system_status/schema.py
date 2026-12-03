from typing import Dict, List
from app.common.base_schema import CamelModel

class SystemStatusResponse(CamelModel):
    status: str
    database: str
    domains: List[str]
    details: Dict[str, str]
