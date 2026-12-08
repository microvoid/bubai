import { useQuery } from '@tanstack/react-query';
import { useBubaiActions, useBubaiAuth } from './BubaiProvider';

export function useActivity(includeRead = false) {
  const { serverUrl, activeOrgId, currentUserId } = useBubaiAuth();
  const { client } = useBubaiActions();
  return useQuery({
    queryKey: ['activity', serverUrl, activeOrgId, currentUserId, includeRead],
    enabled: Boolean(client && currentUserId),
    queryFn: () => client!.getActivity(currentUserId, includeRead),
  });
}
