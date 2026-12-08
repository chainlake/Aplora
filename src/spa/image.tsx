type ImageProps = Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  src: string | { src: string };
  fill?: boolean;
  priority?: boolean;
};

export default function Image({
  alt = '',
  src,
  fill: _fill,
  priority: _priority,
  ...props
}: ImageProps): React.ReactElement {
  // Native images are intentional in the static SPA; image optimization belongs
  // to the delivery layer rather than a server runtime.
  // oxlint-disable-next-line next/no-img-element
  return <img alt={alt} src={typeof src === 'string' ? src : src.src} {...props} />;
}
