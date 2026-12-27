import Link from 'next/link';

export function ErrorNotice({ message, mfa = false }: { message: string; mfa?: boolean }) {
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
      {message}
      {mfa ? (
        <> <Link href="/security/mfa" className="font-semibold underline">Enable MFA</Link></>
      ) : null}
    </div>
  );
}
