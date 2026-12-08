import { useAuthContext } from './auth-context';

export interface AuthUserProfile {
  /** Stable subject identifier (the OIDC `sub` claim). */
  id: string;
  fullName: string | null;
  primaryEmail: string | null;
  imageUrl: string | null;
}

/**
 * Returns `{ user, isLoaded }` for the signed-in user.
 *
 * Deliberately NOT exposing the raw OIDC `User`/claims object here — call
 * sites shouldn't reach into ID token claims directly. Add fields to
 * `AuthUserProfile` as real usages surface instead of exposing everything.
 */
export function useAuthUser(): { user: AuthUserProfile | null; isLoaded: boolean } {
  const { user, isLoaded } = useAuthContext();

  if (!user) return { user: null, isLoaded };

  const profile = user.profile;

  return {
    user: {
      id: profile.sub,
      fullName: profile.name ?? null,
      primaryEmail: profile.email ?? null,
      imageUrl: (profile.picture as string | undefined) ?? null
    },
    isLoaded
  };
}
