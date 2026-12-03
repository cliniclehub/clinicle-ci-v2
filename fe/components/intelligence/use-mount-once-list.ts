"use client"

import type { ApiResponse } from "@/lib/types/api-response-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

/**
 * Loads a list once on mount (same guard as `AgentsPage`) and exposes a stable
 * `refresh`. The fetcher is read from a ref so inline lambdas cannot retrigger the
 * effect (avoids the ResourceCrudPage-style infinite reload loop).
 */
export function useMountOnceList<T>(
  fetcher: () => Promise<ApiResponse<T[]>>,
  label: string
) {
  const fetcherRef = useRef(fetcher)
  fetcherRef.current = fetcher
  const mounted = useRef(false)
  const [rows, setRows] = useState<T[]>([])
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const response = await fetcherRef.current()
      if (handleApiErrorResponse(response, `Failed to load ${label}`)) return
      if (response.status === "success") {
        setRows(response.data || [])
      }
    } catch (error) {
      createClientLogger(`Intelligence:${label}`, "refresh").error(
        `Failed to load ${label}`,
        error as Error
      )
      toast.error(`Failed to load ${label}`)
    } finally {
      setLoading(false)
    }
  }, [label])

  useEffect(() => {
    if (mounted.current) return
    mounted.current = true
    void refresh()
  }, [refresh])

  return { rows, loading, refresh }
}
