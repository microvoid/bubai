import { useQuery } from '@tanstack/react-query';
import { useBubai } from './BubaiProvider';

export function useSolo() {
  const { client, authToken, serverUrl, currentUserId, activeOrgId } = useBubai();
  return useQuery({
    queryKey: ['solo', serverUrl, currentUserId, activeOrgId],
    enabled: Boolean(client && authToken && currentUserId && activeOrgId),
    queryFn: () => client!.getSolo(),
  });
}
