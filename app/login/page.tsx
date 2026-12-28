import LoginPanel from '@/components/LoginPanel';

export const metadata = {
  title: 'Log in — Clutch',
};

interface LoginPageProps {
  searchParams: Promise<{
    error?: string | string[];
    returnTo?: string | string[];
    missing?: string | string[];
    reason?: string | string[];
  }>;
}

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const params = await searchParams;
  const error = typeof params.error === 'string' ? params.error : null;
  const returnTo = typeof params.returnTo === 'string' ? params.returnTo : '/';
  const missing = typeof params.missing === 'string' ? params.missing : null;
  const reason = typeof params.reason === 'string' ? params.reason : null;
  return <LoginPanel error={error} missing={missing} reason={reason} returnTo={returnTo} />;
}
