import { Link as RouterLink } from 'react-router-dom';

interface LinkProps extends Omit<React.ComponentProps<typeof RouterLink>, 'to' | 'prefetch'> {
  href: string;
  prefetch?: boolean;
}

export default function Link({
  href,
  prefetch: _prefetch,
  ...props
}: LinkProps): React.ReactElement {
  return <RouterLink to={href} {...props} />;
}
