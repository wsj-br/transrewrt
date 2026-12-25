import { getCostApi } from "../utils/misc/costUtils";

/**
 * Cost tracking. Calls are recorded by the server, which is the only writer of cost totals.
 * The client reads the lifetime total back from the server and never adds to it locally.
 */
export function useCostTracking() {
  const writeLastApiResult = (payload) => {
    if (window.electronAPI?.writeLastApiResult) {
      return window.electronAPI.writeLastApiResult(payload).catch((err) => {
        console.error("Failed to write last_api_result.json", err);
      });
    }
    return Promise.resolve();
  };

  /** Lifetime total from the server's recorded calls, or null when it cannot be read. */
  const fetchServerTotalCost = async (): Promise<number | null> => {
    const api = getCostApi();
    if (typeof api.getTotalCostFromDatabase !== "function") return null;
    try {
      const data = await api.getTotalCostFromDatabase();
      return typeof data?.total_cost === "number" ? data.total_cost : null;
    } catch (err) {
      console.warn("[CostTracking] could not read total cost from server:", err);
      return null;
    }
  };

  const applyCostToResult = async (setSetting, result) => {
    if (!result.usage) return;
    result.calculated_cost = Number(result.usage.cost) || 0;
    const serverTotal = await fetchServerTotalCost();
    if (serverTotal == null) return;
    result.total_cost = serverTotal;
    await setSetting("total_cost", serverTotal);
  };

  return { writeLastApiResult, applyCostToResult };
}
