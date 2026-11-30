import { GitnaLogo } from '../components/gitna-logo'
import { Loading } from '../components/ui/loading'

export function folderDisplayName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
}

export function Opening({
  path,
  deadline,
  logoURL,
  pending,
}: {
  path: string
  deadline: number
  logoURL?: string
  pending?: boolean
}) {
  const name = folderDisplayName(path)
  return (
    <Loading operation={path} deadline={deadline} pending={pending}>
      <main
        aria-busy="true"
        aria-labelledby="folder-loading-title"
        className="fixed inset-0 z-[100] grid min-h-dvh place-items-center bg-background px-6 text-foreground"
        data-folder-loading
      >
        <div className="flex min-w-0 max-w-full flex-col items-center text-center">
          <div className="flex items-center gap-2.5 text-base font-semibold">
            {logoURL == null ? (
              <GitnaLogo className="size-10" />
            ) : (
              <img src={logoURL} alt="" width={40} height={40} />
            )}
            <span>Gitna</span>
          </div>
          <h1
            id="folder-loading-title"
            className="mt-5 max-w-[min(28rem,calc(100vw-3rem))] truncate text-lg font-semibold"
            title={`Opening ${name}`}
          >
            Opening {name}
          </h1>
          <p className="mt-1.5 text-sm text-muted-foreground" role="status">
            Preparing your folder…
          </p>
          <span
            aria-hidden="true"
            className="mt-5 size-[18px] animate-spin rounded-full border-2 border-border border-t-foreground motion-reduce:animate-none"
          />
        </div>
      </main>
    </Loading>
  )
}
