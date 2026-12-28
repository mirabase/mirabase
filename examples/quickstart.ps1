#Requires -Version 7.0
# quickstart.sh in PowerShell 7: write, read, edit with If-Match, versions, diff, revert, a branch merged into main,
# search, and (with an LLM configured) an answer that cites the reverted version. Needs no modules, curl or jq.
#
#   docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env |
#     ForEach-Object { if ($_ -match "^export (\w+)='(.*)'$") { Set-Item "env:$($Matches[1])" $Matches[2] } }
#   pwsh examples/quickstart.ps1
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Stop-Quickstart([string]$Message) {
  [Console]::Error.WriteLine($Message)
  exit 1
}

if (-not $env:MIRABASE_API_URL) { Stop-Quickstart 'set MIRABASE_API_URL (examples/README.md, Before you start)' }
if (-not $env:MIRABASE_API_KEY) { Stop-Quickstart 'set MIRABASE_API_KEY (examples/README.md, Before you start)' }
# The key goes only to https, or to plain http on this machine. Invoke-Api follows no redirect.
$ThisMachine = '^http://(localhost|127\.[0-9]+\.[0-9]+\.[0-9]+|\[::1])(:[0-9]+)?(/.*)?$'
if ($env:MIRABASE_API_URL -cnotmatch '^https://' -and $env:MIRABASE_API_URL -cnotmatch $ThisMachine) {
  Stop-Quickstart 'MIRABASE_API_URL must be https, or plain http on this machine (localhost, 127.0.0.0/8 or [::1])'
}
$SpaceId = if ($env:SPACE_ID) { $env:SPACE_ID } else { 'default' }
$Space = "/v2/spaces/$SpaceId"
$P = '/notes/launch.md'

# Sends one request and returns its headers and parsed JSON body. Any status but 2xx stops the script, unless its error
# code is $AllowError.
function Invoke-Api {
  param([string]$Method, [string]$Path, $Json, [string]$Markdown, [hashtable]$Headers = @{}, [string]$AllowError)
  $request = @{
    Method             = $Method
    Uri                = "$env:MIRABASE_API_URL$Path"
    Headers            = @{ Authorization = "Bearer $env:MIRABASE_API_KEY" } + $Headers
    MaximumRedirection = 0
    SkipHttpErrorCheck = $true
  }
  if ($Json) {
    $request.ContentType = 'application/json'
    $request.Body = ConvertTo-Json -InputObject $Json -Depth 5
  } elseif ($Markdown) {
    $request.ContentType = 'text/markdown'
    $request.Body = $Markdown
  }
  try {
    $response = Invoke-WebRequest @request
  } catch {
    Stop-Quickstart "$Method $Path failed (redirects are not followed): $($_.Exception.Message)"
  }
  $body = $null
  if ("$($response.Headers['Content-Type'])" -match 'json') { $body = $response.Content | ConvertFrom-Json }
  $ok = $response.StatusCode -ge 200 -and $response.StatusCode -lt 300
  if (-not $ok -and -not ($AllowError -and $body.error.code -eq $AllowError)) {
    Stop-Quickstart "$Method $Path failed: HTTP $($response.StatusCode) $($body.error.code)"
  }
  [pscustomobject]@{ Headers = $response.Headers; Body = $body }
}

# Prints a value as one line of JSON. -InputObject keeps a list with one item a list.
function Write-Json($Value) { ConvertTo-Json -InputObject $Value -Depth 5 -Compress }

'1. write'
$V1 = (Invoke-Api PUT "$Space/files?path=$P" -Markdown "The launch is on March 14.`nTina owns the checklist.`n").Body.version_id
"   version $V1"

'2. read (ETag names the version)'
$read = Invoke-Api GET "$Space/files?path=$P"
"etag: $($read.Headers['ETag'])"

'3. edit with If-Match, then list versions'
$edit = (Invoke-Api PATCH "$Space/files?path=$P" -Headers @{ 'If-Match' = "`"$V1`"" } -Json @{
  edits = @(@{ old_text = 'March 14'; new_text = 'March 21' })
}).Body
Write-Json ([ordered]@{ version_id = $edit.version_id; previous_version_id = $edit.previous_version_id })
$versions = (Invoke-Api GET "$Space/files/versions?path=$P").Body
Write-Json @($versions.data | ForEach-Object { $_.id })

'4. diff against version 1, then revert to it'
(Invoke-Api GET "$Space/files/diff?path=$P&from=$V1").Body.unified_diff
$revert = (Invoke-Api POST "$Space/files/revert?path=$P" -Json @{ version_id = $V1 }).Body
Write-Json @{ latest_version_id = $revert.latest_version_id }

'5. an agent works on a branch, then it is merged'
$branchId = (Invoke-Api POST "$Space/branches" -Json @{ name = "agent/checklist-$(Get-Random)" }).Body.id
$write = (Invoke-Api PUT "$Space/files?path=/notes/checklist.md&branch=$branchId" `
  -Markdown "- [ ] Freeze the API`n- [ ] Publish the SDK`n").Body
Write-Json ([ordered]@{ path = $write.path; changed = $write.changed })
$checkpoint = (Invoke-Api POST "$Space/branches/$branchId/checkpoints" -Json @{ name = 'draft-1' }).Body
Write-Json ([ordered]@{ id = $checkpoint.id; name = $checkpoint.name })
$diff = (Invoke-Api GET "$Space/branches/$branchId/diff").Body
$diff.data | ForEach-Object { "$($_.change) $($_.path)" }
$merge = (Invoke-Api POST "$Space/branches/$branchId/merge" -Headers @{ 'Idempotency-Key' = "merge-$branchId" } -Json @{
  message = 'Add the launch checklist'; on_conflict = 'abort'
}).Body
Write-Json ([ordered]@{ state = $merge.state; merged = $merge.merged })

'6. search'
$search = (Invoke-Api POST '/v2/retrieval/search' -Json @{ query = 'who owns the checklist' }).Body
Write-Json @($search.data | Select-Object -First 3 -Property path, version_id)

'7. answer (needs an LLM; 503 answer_not_configured without one)'
$answer = (Invoke-Api POST '/v2/retrieval/answer' -AllowError 'answer_not_configured' -Json @{
  question = 'When is the launch, and who owns the checklist?'
}).Body
if ($answer.error) {
  Write-Json @{ error = $answer.error.code }
} else {
  Write-Json ([ordered]@{
      status    = $answer.status
      answer    = $answer.answer
      citations = @($answer.citations | Select-Object -Property path, version_id)
    })
}
