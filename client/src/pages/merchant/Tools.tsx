import { useState } from "react";
import { useLocation, useSearch } from "wouter";
import { MerchantToolsDirectory } from "@/components/merchant/MerchantToolsDirectory";
import { normalizeBusinessType } from "@/components/merchant/navigation";
import { readToolFilters, toolsLocation } from "@/lib/merchant-tools-search";
import { trpc } from "@/lib/trpc";
export default function MerchantTools() {
  const search = useSearch(),
    [, navigate] = useLocation();
  const [showAllTools, setShowAllTools] = useState(false);
  const { data: merchant } = trpc.merchants.getCurrent.useQuery(undefined, {
    staleTime: 30_000,
  });
  const businessType = normalizeBusinessType(merchant?.businessType);
  const filters = readToolFilters(search);
  return (
    <MerchantToolsDirectory
      filters={filters}
      unknownSection={filters.unknownSection}
      businessType={businessType}
      showAllTools={showAllTools}
      onToggleShowAll={() => setShowAllTools((current) => !current)}
      onChange={(next, replace) => navigate(toolsLocation(next), { replace })}
    />
  );
}
