import {
  useLocation as useReactRouterLocation,
  useNavigate,
  useParams as useReactRouterParams,
  useSearchParams
} from 'react-router-dom';
import { prefetchRouteByHref } from '@/lib/route-prefetch';

export function usePathname(): string {
  return useReactRouterLocation().pathname;
}

export function useCurrentPath(): string {
  const { pathname, search, hash } = useReactRouterLocation();
  return `${pathname}${search}${hash}`;
}

export function useRouter(): {
  back: () => void;
  forward: () => void;
  prefetch: (_href: string) => void;
  push: (href: string) => void;
  refresh: () => void;
  replace: (href: string) => void;
} {
  const navigate = useNavigate();
  return {
    back: () => navigate(-1),
    forward: () => navigate(1),
    prefetch: (href: string) => prefetchRouteByHref(href),
    push: (href) => navigate(href),
    refresh: () => window.location.reload(),
    replace: (href) => navigate(href, { replace: true })
  };
}

export function useParams<
  T extends Record<string, string | string[] | undefined> = Record<string, string>
>(): T {
  return useReactRouterParams() as T;
}

export function useSearchParamsCompat(): URLSearchParams {
  const [params] = useSearchParams();
  return params;
}

export { useSearchParamsCompat as useSearchParams };

export function notFound(): never {
  throw new Error('NOT_FOUND');
}
