import { all, either, exact, except, isOption, none, sub, texts, version, type Check } from "./checks.ts"

const GIT_LONG = new Set(
  "short branch porcelain oneline stat shortstat numstat name-only name-status cached staged graph all decorate format pretty date author since until follow abbrev-ref show-toplevel show-current verify is-inside-work-tree git-dir list contains merged no-merged verbose others exclude-standard modified deleted max-count no-color no-pager no-ext-diff no-textconv check word-diff ignore-all-space ignore-cr-at-eol ignore-space-at-eol diff-filter reverse first-parent merges no-merges abbrev-commit quiet heads tags remotes left-right count cherry-pick unified summary ignored untracked-files grep find-renames raw patch no-patch full-history topo-order date-order ignore-blank-lines minimal patience histogram function-context binary full-index skip not branches simplify-by-decoration boundary children parents symbolic-full-name is-bare-repository is-shallow-repository git-common-dir show-cdup points-to sort column omit-empty show-pulls walk-reflogs name long directory killed recurse-submodules ignore-submodules ahead-behind find-copies color color-words compact-summary cc exit-code src-prefix dst-prefix no-prefix inter-hunk-context all-match invert-grep regexp-ignore-case perl-regexp extended-regexp fixed-strings use-mailmap cherry cherry-mark cherry-pick left-only right-only abbrev root line-porcelain incremental show-email show-name show-number disk-usage exclude object-only full-tree full-name deduplicate no-renames line-number files-with-matches ignore-case word-regexp heading break and or max-depth committer shortstat absolute-git-dir show-prefix error-unmatch stage eol dirstat".split(
    " ",
  ),
)
const gitOptions: Check = (args) =>
  args.every(({ value, glob }) => {
    if (glob) return false
    if (value === "--") return true
    if (value.startsWith("--")) return GIT_LONG.has(value.slice(2).split("=")[0] as string)
    // -O は外部コマンドや並び順ファイルの指定。
    return !isOption(value) || /^-([a-zA-NP-Z]*[0-9]*|[SGLU].*)$/.test(value)
  })
export const git: Check = (args) => {
  let rest = [...args]
  for (;;) {
    if (rest[0]?.value === "-C" && rest[1] && !isOption(rest[1].value)) rest = rest.slice(2)
    else if (
      rest[0]?.value === "-c" &&
      /^(core\.(quotepath|safecrlf|autocrlf|fsmonitor)=(false|off|0)|color\.ui=(false|never|always)|core\.pager=cat|log\.showsignature=false|i18n\.\w+=utf-?8)$/i.test(
        rest[1]?.value ?? "",
      )
    )
      rest = rest.slice(2)
    else if (rest[0]?.value === "--no-pager") rest = rest.slice(1)
    else break
  }
  const name = /^[a-z][\w./-]*$/i
  return either(
    version,
    sub({
      status: gitOptions,
      log: gitOptions,
      show: gitOptions,
      // 作業場所の外を指すと、--no-index と同じくフォルダどうしを比べて中身を出す。
      // --no-index は、ファイル名と行数だけを出す形（--stat など）のときだけ。
      diff: (tail) =>
        tail.every(({ value }) => isOption(value) || !/^[\\/~]|^[A-Za-z]:|(^|[\\/])\.\.([\\/]|$)/.test(value)) &&
        (tail.some(({ value }) => value === "--no-index")
          ? tail.some(({ value }) => /^--(stat|numstat|shortstat|name-only|name-status)(=|$)/.test(value)) &&
            tail.every(
              ({ value, glob }) =>
                !glob &&
                (!isOption(value) ||
                  /^--(no-index|stat|numstat|shortstat|name-only|name-status|exit-code|quiet|no-color|no-renames)(=\d+(,\d+)*)?$/.test(
                    value,
                  )),
            )
          : gitOptions(tail)),
      "rev-parse": gitOptions,
      "rev-list": gitOptions,
      "ls-files": gitOptions,
      "ls-tree": gitOptions,
      blame: gitOptions,
      shortlog: gitOptions,
      "merge-base": gitOptions,
      describe: gitOptions,
      "cat-file": gitOptions,
      "show-ref": gitOptions,
      "for-each-ref": gitOptions,
      "ls-remote": all(/^(origin|upstream|--heads|--tags|--refs|-h|-t|-q|HEAD|main|master|refs\/[\w./*-]+)$/),
      "name-rev": gitOptions,
      cherry: gitOptions,
      "range-diff": gitOptions,
      whatchanged: gitOptions,
      "diff-tree": gitOptions,
      "diff-index": gitOptions,
      "diff-files": gitOptions,
      "check-ref-format": gitOptions,
      "check-attr": all(/^(-a|--all|--|[^-].*)$/),
      "verify-commit": all(/^(-v|[\w./~^-]+)$/),
      "verify-tag": all(/^(-v|[\w./~^-]+)$/),
      // -O は束ねた形でも外部コマンドを起動する。
      grep: (tail) =>
        gitOptions(tail) &&
        tail.every(({ value }) => !isOption(value) || value.startsWith("--") || /^-[a-zA-NP-Z]+[0-9]*$/.test(value)) &&
        !tail.some(({ value }) => value === "--no-index"),
      "symbolic-ref": all(/^(HEAD|--short|-q|refs\/remotes\/origin\/HEAD)$/),
      fsck: all(/^(--no-dangling|--full|--no-progress|--connectivity-only)$/),
      lfs: sub({ "ls-files": all(/^(-[las]|--\w+|[\w./-]+)$/), status: none, version: none, env: none }),
      "sparse-checkout": sub({ list: none }),
      rerere: sub({ status: none }),
      notes: sub({ list: none, show: none }),
      bisect: sub({ log: none }),
      version: none,
      init: all(/^(-q|--quiet|-b|main|master|\.|[A-Za-z][\w-]*)$/),
      pull: (tail) => tail[0]?.value === "--ff-only" && tail.length <= 3 && all(/^(--ff-only|[A-Za-z][\w./-]*)$/)(tail),
      "check-ignore": all(/^(-v|[^-].*)$/),
      "count-objects": all(/^-[vH]+$/),
      reflog: (tail) => tail.length === 0 || (/^(show|-\d+)$/.test(tail[0]?.value ?? "") && gitOptions(tail)),
      branch: either(
        all(
          /^(-a|-r|-v|-vv|-l|-avv|-av|-rv|--list|--show-current|--all|--remotes|--verbose|--no-color|--sort=-?\w+|--format=.*)$/,
        ),
        (tail) =>
          /^(--list|--contains|--merged|--no-merged|--points-at)$/.test(tail[0]?.value ?? "") &&
          tail.length <= 2 &&
          !isOption(tail[1]?.value ?? "x"),
      ),
      tag: (tail) =>
        tail.length === 0 ||
        (/^(--contains|--points-at|--merged)$/.test(tail[0]?.value ?? "") &&
          tail.length === 2 &&
          !isOption(tail[1]?.value ?? "-")) ||
        (/^(-l|--list|-n\d*)$/.test(tail[0]?.value ?? "") && all(/^(-[ln]\d*|--list|[^-].*)$/)(tail)),
      remote: (tail) =>
        tail.length === 0 ||
        (tail.length === 2 && /^(show|get-url)$/.test(tail[0]?.value ?? "") && /^[\w-]+$/.test(tail[1]?.value ?? "")) ||
        (tail.length === 1 && /^(-v|--verbose)$/.test(tail[0]?.value ?? "")),
      stash: (tail) =>
        tail[0]?.value === "list"
          ? tail.length === 1
          : tail[0]?.value === "show" && all(/^(show|-p|--stat|--name-only|--name-status|stash@\{\d+\}|\d+)$/)(tail),
      worktree: (tail) => tail.length >= 1 && tail[0]?.value === "list" && all(/^(list|--porcelain)$/)(tail),
      submodule: (tail) => tail.length === 1 && tail[0]?.value === "status",
      config: (tail) =>
        (tail.length === 1 &&
          /^(user\.(name|email)|core\.\w+|init\.defaultbranch|pull\.rebase|push\.default)$/i.test(
            tail[0]?.value ?? "",
          )) ||
        (tail.length === 2 &&
          /^--(global|local|system)$/.test(tail[0]?.value ?? "") &&
          /^(user\.(name|email)|core\.\w+|init\.defaultbranch)$/i.test(tail[1]?.value ?? "")) ||
        (tail.length === 2 &&
          tail[0]?.value === "--get" &&
          /^(user\.(name|email)|init\.defaultbranch|core\.\w+)$/i.test(tail[1]?.value ?? "")),
      // 戻せる変更だけ。
      add: all(/^(-A|-u|-N|--all|--update|--|[^-].*)$/),
      commit: (tail) => {
        let i = 0
        for (; i < tail.length; i++) {
          const value = tail[i]?.value ?? ""
          if (/^(-m|-qm|-am|-aqm|-qam)$/.test(value)) i++
          else if (!/^(-q|-a|--quiet|-s)$/.test(value)) return false
        }
        return i === tail.length && tail.some(({ value }) => /^-[aq]*m$/.test(value))
      },
      switch: (tail) => tail.length === 2 && tail[0]?.value === "-c" && name.test(tail[1]?.value ?? ""),
      checkout: (tail) => tail.length === 2 && tail[0]?.value === "-b" && name.test(tail[1]?.value ?? ""),
      fetch: (tail) =>
        tail.length === 0 ||
        (tail.length <= 4 &&
          all(/^(origin|upstream|--all|-q|--quiet|--tags|--no-tags|main|master|dev|develop)$/)(tail)),
    }),
  )(rest)
}

/** 取得だけ。送信の指定があれば通さない。 */
const ghApi: Check = (args) =>
  /^\/?(repos|orgs|users?|search|rate_limit|gists|notifications|licenses)\b[\w./{}?=&:%+-]*$/.test(
    args[0]?.value ?? "",
  ) &&
  !/token|secret|key/i.test(args[0]?.value ?? "") &&
  args
    .slice(1)
    .every(
      ({ value }, index, rest) =>
        !/env/i.test(value) &&
        (/^(--paginate|-q|--jq|--silent|-i|--include)$/.test(value) ||
          /^(-q|--jq)$/.test(rest[index - 1]?.value ?? "")),
    )
export const gh: Check = either(
  version,
  exact(
    "status",
    "extension list",
    "alias list",
    "org list",
    "cache list",
    "variable list",
    "auth status",
    "gist list",
    "project list",
  ),
  (args) => {
    const [group, action] = texts(args)
    if (group === "api") {
      // 取得と明示したもの。値は固定の文字だけ。
      const at = args.findIndex(({ value }) => /^(-X|--method)$/.test(value))
      if (at < 0) return ghApi(args.slice(1))
      if (args[at + 1]?.value !== "GET" || args.filter(({ value }) => /^(-X|--method)/.test(value)).length !== 1)
        return false
      const rest = args.filter((_, index) => index !== at && index !== at + 1)
      return ghApi(
        rest
          .slice(1)
          .filter(
            ({ value }, index, list) =>
              !(/^(-f|--raw-field)$/.test(value) && /^\w+=[\w.:/ -]+$/.test(list[index + 1]?.value ?? "")) &&
              !(/^(-f|--raw-field)$/.test(list[index - 1]?.value ?? "") && /^\w+=[\w.:/ -]+$/.test(value)),
          ),
      )
    }
    if (group === "search")
      return /^(repos|issues|prs|code|commits)$/.test(action ?? "") && except(/^(-w$|--web)/)(args)
    if (
      args.some(({ value }) => /^--web|env/i.test(value) || (value === "-w" && !(group === "run" && action === "list")))
    )
      return false
    return (
      (/^(pr|issue|run|repo|release|workflow|label|ruleset)$/.test(group ?? "") &&
        /^(view|list|status|checks|diff|watch)$/.test(action ?? "")) ||
      (group === "auth" && action === "status" && args.length === 2)
    )
  },
)
