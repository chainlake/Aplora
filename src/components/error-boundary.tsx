'use client';

import { Component } from 'react';
import { useTranslation } from 'react-i18next';

interface Props {
  children: React.ReactNode;
  fallback?: React.ReactNode;
}

interface State {
  hasError: boolean;
}

function DefaultErrorFallback() {
  const { t } = useTranslation();
  return (
    <div className='flex flex-1 items-center justify-center p-4'>
      <div className='text-center'>
        <h2 className='text-lg font-semibold'>{t('errorBoundary.title')}</h2>
        <p className='text-muted-foreground mt-1 text-sm'>{t('errorBoundary.desc')}</p>
      </div>
    </div>
  );
}

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return this.props.fallback ?? <DefaultErrorFallback />;
    }

    return this.props.children;
  }
}
