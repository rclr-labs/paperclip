import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Company } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { companiesApi } from "@/api/companies";
import { environmentsApi } from "@/api/environments";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Instance-admin pin of the company's execution environment. Every run of a
 * pinned company executes on that environment and nowhere else. Members who
 * are not instance admins see the pin read-only.
 */
export function CompanyPinnedEnvironmentSetting({ company }: { company: Company }) {
  const queryClient = useQueryClient();
  const boardAccess = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    retry: false,
    staleTime: 30_000,
  });
  const environments = useQuery({
    queryKey: queryKeys.environments.list(company.id),
    queryFn: () => environmentsApi.list(company.id),
  });
  const mutation = useMutation({
    mutationFn: (requiredEnvironmentId: string | null) =>
      companiesApi.update(company.id, { requiredEnvironmentId }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
    },
  });
  const isInstanceAdmin =
    boardAccess.data?.source === "local_implicit" || boardAccess.data?.isInstanceAdmin === true;
  const pinned = company.requiredEnvironmentId ?? null;
  const pinnedName = environments.data?.find((env) => env.id === pinned)?.name ?? pinned;
  const options = (environments.data ?? []).filter((env) => env.status !== "archived" || env.id === pinned);

  return (
    <div className="max-w-2xl space-y-2" data-testid="company-settings-pinned-environment">
      <div className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
        Execution environment pin
      </div>
      <p className="text-xs text-muted-foreground">
        When set, every agent run of this organization executes on this environment only.
        Only instance admins can change it.
      </p>
      {isInstanceAdmin ? (
        <select
          aria-label="Pinned execution environment"
          className="h-9 w-full rounded-md border bg-transparent px-2 text-sm"
          value={pinned ?? ""}
          disabled={mutation.isPending || environments.isLoading}
          onChange={(event) => mutation.mutate(event.target.value || null)}
        >
          <option value="">None</option>
          {options.map((env) => (
            <option key={env.id} value={env.id}>
              {env.name} ({env.driver})
            </option>
          ))}
        </select>
      ) : (
        <div className="text-sm">{pinned ? pinnedName : "None"}</div>
      )}
      {mutation.isError && (
        <span className="text-xs text-destructive">
          {mutation.error instanceof Error ? mutation.error.message : "Failed to save"}
        </span>
      )}
    </div>
  );
}
