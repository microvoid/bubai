import { useQuery } from '@tanstack/react-query';
import { useBubai } from './BubaiProvider';

export function useActivity(includeRead = false) {
  const { client, serverUrl, activeOrgId, currentUserId } = useBubai();
  return useQuery({
    queryKey: ['activity', serverUrl, activeOrgId, currentUserId, includeRead],
    enabled: Boolean(client && currentUserId),
    queryFn: () => client!.getActivity(currentUserId, includeRead),
  });
}
