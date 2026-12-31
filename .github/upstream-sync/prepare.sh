#!/usr/bin/env bash
#
# Decide whether there is something for the agent to do, and if so, check out the
# upstream-sync branch and collect what the agent needs in .upstream-sync/.
#
# Outputs:
#   mode      "sync" for new upstream commits, "revise" for a maintainer comment,
#             or unset if there is nothing to do
#   pr        number of the open pull request, if any
#   start     commit that the agent's work is based on
#   upstream  latest upstream commit

set -euo pipefail

branch=upstream-sync
work=.upstream-sync

output() {
    echo "$1=$2" >> "$GITHUB_OUTPUT"
}

# find_pr STATE FILTER: newest pull request from this repository's sync branch.
# Anyone can open one from a branch of the same name in another fork.
find_pr() {
    gh pr list --repo "$GITHUB_REPOSITORY" --state "$1" --head "$branch" \
        --json number,isCrossRepository,mergedAt \
        --jq "map(select((.isCrossRepository | not) and $2))[0].number // empty"
}

# Only the maintainer and this workflow are quoted: others could mislead the agent
discussion() {
    gh pr view "$1" --repo "$GITHUB_REPOSITORY" --json body,comments,reviews --jq '
        def trusted: .authorAssociation == "OWNER" or .author.login == "github-actions";
        "### Pull request\n\n\(.body)",
        (.comments[] | select(trusted) | "### Comment by \(.author.login)\n\n\(.body)"),
        (.reviews[] | select(trusted and .body != "") | "### Review by \(.author.login)\n\n\(.body)")'
    gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$1/comments" --jq '
        .[] | select(.author_association == "OWNER")
        | "### Review comment on \(.path):\(.line // .original_line // "?")\n\n\(.body)"'
}

# In a function, so that bash has read all of it before switching branches
main() {
    local start upstream open declined='' mode=sync

    git config user.name "github-actions[bot]"
    git config user.email "41898282+github-actions[bot]@users.noreply.github.com"

    git fetch -q --no-tags "https://github.com/$UPSTREAM.git" "$UPSTREAM_BRANCH"
    upstream=$(git rev-parse FETCH_HEAD)
    start=$(git rev-parse HEAD)

    # Add to the open pull request, if there is one
    open=$(find_pr open true)
    if [ -n "$open" ]; then
        start=$(git rev-parse "origin/$branch")
    fi

    if [ -n "${COMMENT:-}" ]; then
        if [ "$open" != "$PR_NUMBER" ]; then
            echo "Pull request #$PR_NUMBER is not an open upstream sync"
            return
        fi
        mode=revise
    elif git merge-base --is-ancestor "$upstream" "$start"; then
        echo "No new upstream commits"
        return
    elif [ -z "$open" ]; then
        declined=$(find_pr closed '.mergedAt == null')
        if [ -n "$declined" ] && [ "$GITHUB_EVENT_NAME" != workflow_dispatch ]; then
            git fetch -q origin "refs/pull/$declined/head"
            if git merge-base --is-ancestor "$upstream" FETCH_HEAD; then
                echo "Already declined in #$declined"
                return
            fi
        fi
    fi

    mkdir "$work"
    echo "/$work/" >> .git/info/exclude
    cp .github/upstream-sync/instructions.md "$work/prompt.md"

    git switch -q -C "$branch" "$start"
    git diff "$(git merge-base "$start" "$upstream")" "$start" \
        -- . ':!package-lock.json' > "$work/fork.patch"

    {
        echo
        echo "# This run"
        echo
    } >> "$work/prompt.md"

    if [ "$mode" = revise ]; then
        discussion "$open" > "$work/discussion.md"
        {
            echo "The maintainer commented on your open proposal. Answer the comment and make the"
            echo "changes it asks for. The report only has to cover this comment. Earlier messages"
            echo "and test results are in \`$work/discussion.md\`. The comment:"
            echo
            printf '%s\n' "$COMMENT"
        } >> "$work/prompt.md"
    else
        git log --reverse --stat -p --format=fuller "$start..$upstream" > "$work/commits.patch"
        # Conflicts are expected here, and left for the agent
        git merge --no-commit --no-ff "$upstream" || true
        git rev-parse -q --verify MERGE_HEAD > /dev/null
        {
            echo "Review these new upstream commits (full patches in \`$work/commits.patch\`):"
            echo
            git log --reverse --format='- %h %s' "$start..$upstream"
            echo
            echo "Files with merge conflicts:"
            echo
            git diff --name-only --diff-filter=U | sed 's/^/- /'
        } >> "$work/prompt.md"
        if [ -n "$open$declined" ]; then
            discussion "${open:-$declined}" > "$work/discussion.md"
            {
                echo
                if [ -n "$open" ]; then
                    echo "They are added to your open proposal, which is already part of the files."
                else
                    echo "The maintainer declined your previous proposal, which had some of these commits."
                fi
                echo "Take the discussion in \`$work/discussion.md\` into account."
            } >> "$work/prompt.md"
        fi
    fi

    output mode "$mode"
    output pr "$open"
    output start "$start"
    output upstream "$upstream"
}

main

# vim:set sw=4 sts=4 et:
