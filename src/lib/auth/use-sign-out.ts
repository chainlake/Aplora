import { useAuthContext } from './auth-context';

/** Signs the user out through the auth context. */
export function useSignOut(): () => Promise<void> {
  const { signOut } = useAuthContext();
  return signOut;
}
