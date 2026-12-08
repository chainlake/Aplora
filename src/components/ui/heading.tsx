'use client';

interface HeadingProps {
  title: string;
  description: string;
}

export function Heading({ title, description }: HeadingProps) {
  return (
    <div>
      {/* Phone (<768px): step down one grade — 24px wraps long titles into
          2-3 lines and eats vertical space on 390px. Desktop unchanged. */}
      <h1 className='text-xl font-medium tracking-tight md:text-2xl'>{title}</h1>
      <p className='text-muted-foreground text-body'>{description}</p>
    </div>
  );
}
