import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || '页面渲染出现意外异常。',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Our Future console render error:', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="error-boundary-screen" role="alert">
          <AlertTriangle size={28} aria-hidden="true" />
          <h1>页面渲染遇到异常</h1>
          <p>{this.state.message}</p>
          <button
            type="button"
            className="ink-button"
            onClick={() => {
              this.setState({ hasError: false, message: '' });
            }}
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>尝试恢复界面</span>
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
