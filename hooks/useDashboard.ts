import { useQuery } from '@tanstack/react-query';
import { dashboardService } from '../services/dashboardService';
import { useCurrentUser } from './useCurrentUser';

// Polling interval: 30 seconds (API routes filter by organization)
const POLLING_INTERVAL = 30000;

export const useDashboardController = (initialData?: { stats: any, recentCampaigns: any[] }, period: string = '7D') => {
  const { activeOrgId } = useCurrentUser()

  const statsQuery = useQuery({
    queryKey: ['dashboardStats', activeOrgId, period],
    queryFn: () => dashboardService.getStats(period),
    placeholderData: initialData?.stats,
    refetchInterval: POLLING_INTERVAL,
    staleTime: 15000,
    gcTime: 60000,
    refetchOnMount: true,
    refetchOnWindowFocus: 'always',
  });

  const recentCampaignsQuery = useQuery({
    queryKey: ['recentCampaigns', activeOrgId],
    queryFn: dashboardService.getRecentCampaigns,
    placeholderData: initialData?.recentCampaigns,
    refetchInterval: POLLING_INTERVAL,
    staleTime: 20000,
    gcTime: 120000,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
  });

  return {
    stats: statsQuery.data,
    recentCampaigns: recentCampaignsQuery.data,
    isLoading: statsQuery.isLoading && !statsQuery.data,
    isFetching: statsQuery.isFetching || recentCampaignsQuery.isFetching,
    isError: statsQuery.isError || recentCampaignsQuery.isError,
    refetch: () => {
      statsQuery.refetch();
      recentCampaignsQuery.refetch();
    }
  };
};

