/**
 * Browser half of dsh-bili2music: a compact dock panel below the composer that
 * submits `/bili <url>` through the same Host command the chat composer uses.
 */
window.__ModuleLoader__.load({
  id: 'dsh-bili2music',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef } = React
    const NS = 'bili2music'

    const zh = {
      placeholder: '粘贴 B 站链接，转成可导入网易云的音频（默认 FLAC）',
      convert: '转换',
      converting: '转换中',
      openFolder: '打开文件夹',
      ready: '已转换',
      failed: '失败',
      unknownCommand: '命令 /bili 未注册，请确认插件已启用',
      hint: '首次使用会先下载 ffmpeg（约 80 MB）',
      empty: '请先粘贴 B 站链接',
      login: '登录态',
      loginTitle: '设置 B 站登录态（会员 / Hi-Res 无损）',
      loginPlaceholder: '粘贴 SESSDATA 的值，或整段 Cookie',
      loginSubmit: '保存登录态',
      loginCancel: '取消',
      loginEmptyHint: '空着点「保存登录态」可查看获取 SESSDATA 的步骤',
      qrLogin: '扫码登录',
      qrHint: '用 B 站手机 App 扫码，登录态只保存在本机',
      qrWaiting: '等待扫码…',
      qrPolling: '二维码已生成，扫码后请确认',
      qrScanned: '已扫码，请在手机上确认',
      qrExpired: '二维码已过期',
      qrRefresh: '刷新二维码',
      qrSuccess: '已登录',
      qrFail: '扫码登录失败',
      qrNew: '重新生成二维码',
    }
    const en = {
      placeholder: 'Paste a Bilibili URL to save its audio (FLAC by default)',
      convert: 'Convert',
      converting: 'Converting',
      openFolder: 'Open folder',
      ready: 'Saved',
      failed: 'Failed',
      unknownCommand: '/bili is not registered; check that the plugin is enabled',
      hint: 'The first run downloads ffmpeg (~80 MB)',
      empty: 'Paste a Bilibili URL first',
      login: 'Login',
      loginTitle: 'Save a Bilibili login for member-only and Hi-Res audio',
      loginPlaceholder: 'Paste the SESSDATA value or a full cookie string',
      loginSubmit: 'Save login',
      loginCancel: 'Cancel',
      loginEmptyHint: 'Leave it empty and press Save login to see instructions',
      qrLogin: 'Scan QR code',
      qrHint: 'Scan with the Bilibili mobile app; the login stays on this machine',
      qrWaiting: 'Waiting for the scan…',
      qrPolling: 'QR code ready, confirm on your phone after scanning',
      qrScanned: 'Scanned, confirm on your phone',
      qrExpired: 'QR code expired',
      qrRefresh: 'Refresh QR code',
      qrSuccess: 'Signed in',
      qrFail: 'QR login failed',
      qrNew: 'Generate a new QR code',
    }

    const labelStyle = { fontSize: 12, lineHeight: '18px' }
    const inputStyle = {
      flex: 1,
      minWidth: 0,
      padding: '3px 6px',
      border: 0,
      outline: 'none',
      background: 'transparent',
      color: 'inherit',
      fontSize: 13,
    }
    const smallButtonStyle = {
      flex: 'none',
      padding: '3px 8px',
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      fontSize: 12,
    }

    /** Poll interval for a pending QR login session. */
    const QR_POLL_MS = 2000

    /**
     * Turn the base64 module bits the Host sends into one SVG path command
     * string, so the panel draws the QR code without its own encoder.
     */
    const decodeQrPath = (size, bits) => {
      let raw = ''
      try {
        raw = window.atob(bits)
      } catch {
        return ''
      }
      const commands = []
      for (let row = 0; row < size; row += 1) {
        for (let col = 0; col < size; col += 1) {
          const index = row * size + col
          const byte = raw.charCodeAt(index >> 3)
          if (byte & (0x80 >> (index & 7))) commands.push(`M${col} ${row}h1v1h-1z`)
        }
      }
      return commands.join('')
    }

    /** First line of a command result, or '' when the command failed. */
    const resultLine = (result) => {
      const outcome = result && result.value ? result.value.result : null
      if (!outcome || typeof outcome.text !== 'string') return ''
      return String(outcome.text).split('\n')[0]
    }

    function Panel(props) {
      const { t, submit } = props
      const [url, setUrl] = useState('')
      const [busy, setBusy] = useState(false)
      const [status, setStatus] = useState(null)
      const [elapsed, setElapsed] = useState(0)
      const [loginOpen, setLoginOpen] = useState(false)
      const [loginValue, setLoginValue] = useState('')
      const [loginBusy, setLoginBusy] = useState(false)
      const [qr, setQr] = useState(null)
      const [qrPhase, setQrPhase] = useState('idle')
      const [qrBusy, setQrBusy] = useState(false)
      const timerRef = useRef(null)
      const qrTimerRef = useRef(null)
      const qrPath = useMemo(() => (qr ? decodeQrPath(qr.size, qr.bits) : ''), [qr])

      useEffect(() => () => {
        if (timerRef.current) clearInterval(timerRef.current)
        if (qrTimerRef.current) clearInterval(qrTimerRef.current)
      }, [])

      const stopTimer = () => {
        if (timerRef.current) {
          clearInterval(timerRef.current)
          timerRef.current = null
        }
      }

      const stopQrTimer = () => {
        if (qrTimerRef.current) {
          clearInterval(qrTimerRef.current)
          qrTimerRef.current = null
        }
      }

      const showQrFailure = (text) => {
        stopQrTimer()
        setQrPhase('idle')
        setQr(null)
        setStatus({ kind: 'error', text: text || t('qrFail') })
      }

      const pollQr = (key) => {
        stopQrTimer()
        qrTimerRef.current = setInterval(() => {
          if (!submit) return
          submit(`/bili qr ${key}`)
            .then((result) => {
              const line = resultLine(result) || ''
              const parts = line.split('|')
              const state = parts[0]
              if (state === 'PENDING') return
              if (state === 'SCANNED') {
                setQrPhase('scanned')
                return
              }
              if (state === 'CONFIRMED') {
                stopQrTimer()
                setQrPhase('confirmed')
                setQr(null)
                const uname = parts[1] || ''
                const isVip = parts[2] === '1'
                const vipLabel = parts[3] || ''
                const vipText = isVip ? `，大会员${vipLabel ? `（${vipLabel}）` : ''}` : ''
                setStatus({ kind: 'success', text: `${t('qrSuccess')}: ${uname}${vipText}` })
                setLoginOpen(false)
                setLoginValue('')
                return
              }
              if (state === 'EXPIRED') {
                stopQrTimer()
                setQrPhase('expired')
                return
              }
              showQrFailure(line)
            })
            .catch(() => {})
        }, QR_POLL_MS)
      }

      const startQrScan = () => {
        if (!submit || qrBusy) return
        setQrBusy(true)
        setQrPhase('waiting')
        setQr(null)
        submit('/bili qr')
          .then((result) => {
            const parts = (resultLine(result) || '').split('|')
            if (parts[0] !== 'QR' || parts.length < 4) {
              const outcome = result && result.value ? result.value.result : null
              showQrFailure(outcome && outcome.text ? outcome.text : t('qrFail'))
              return
            }
            setQr({ key: parts[1], size: Number(parts[2]), bits: parts[3] })
            setQrPhase('polling')
            pollQr(parts[1])
          })
          .catch((error) => showQrFailure(String((error && error.message) || error)))
          .finally(() => setQrBusy(false))
      }

      const closeLogin = () => {
        setLoginOpen(false)
        stopQrTimer()
      }

      const qrHintText = () => {
        if (qrPhase === 'scanned') return t('qrScanned')
        if (qrPhase === 'expired') return t('qrExpired')
        if (qrPhase === 'polling') return t('qrPolling')
        if (qrPhase === 'waiting') return t('qrWaiting')
        return t('qrHint')
      }

      const openFolder = () => {
        if (!submit) return
        submit('/bili open').catch(() => {})
      }

      const handleResult = (result) => {
        if (!result || result.ok !== true) {
          const failure = result && result.error ? `${result.error.code}: ${result.error.message}` : t('failed')
          setStatus({ kind: 'error', text: failure })
          return false
        }
        if (result.value === undefined) {
          setStatus({ kind: 'error', text: t('unknownCommand') })
          return false
        }
        const outcome = result.value.result
        if (!outcome || outcome.kind !== 'success') {
          setStatus({ kind: 'error', text: (outcome && outcome.text) || t('failed') })
          return false
        }
        setStatus({ kind: 'success', text: outcome.text || t('ready') })
        return true
      }

      const convert = () => {
        const value = url.trim()
        if (busy) return
        if (value === '') {
          setStatus({ kind: 'error', text: t('empty') })
          return
        }
        if (!submit) {
          setStatus({ kind: 'error', text: t('unknownCommand') })
          return
        }
        setBusy(true)
        setElapsed(0)
        setStatus({ kind: 'info', text: t('hint') })
        const started = Date.now()
        timerRef.current = setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000)
        submit(`/bili ${value}`)
          .then((result) => {
            if (handleResult(result)) setUrl('')
          })
          .catch((error) => setStatus({ kind: 'error', text: String((error && error.message) || error) }))
          .finally(() => {
            stopTimer()
            setBusy(false)
          })
      }

      const saveLogin = () => {
        if (loginBusy || !submit) return
        setLoginBusy(true)
        setStatus({ kind: 'info', text: t('hint') })
        submit(`/bili login ${loginValue.trim()}`.trim())
          .then((result) => {
            if (handleResult(result)) {
              setLoginValue('')
              setLoginOpen(false)
            }
          })
          .catch((error) => setStatus({ kind: 'error', text: String((error && error.message) || error) }))
          .finally(() => setLoginBusy(false))
      }

      const statusColor = status === null
        ? 'var(--dsw-alias-label-secondary)'
        : status.kind === 'error'
          ? 'var(--dsw-alias-state-error-primary)'
          : status.kind === 'success'
            ? 'var(--dsw-alias-state-success-primary)'
            : 'var(--dsw-alias-label-secondary)'

      return h('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          width: '100%',
          padding: '2px 2px 4px',
          color: 'var(--dsw-alias-label-primary)',
        },
      },
      h('div', {
        key: 'bar',
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          width: '100%',
          padding: '5px 8px',
          borderRadius: 10,
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-layer-1)',
        },
      },
      h('span', { key: 'glyph', style: { ...labelStyle, opacity: 0.85 }, 'aria-hidden': true }, '♪'),
      h('input', {
        key: 'input',
        type: 'text',
        value: url,
        placeholder: t('placeholder'),
        disabled: busy,
        spellCheck: false,
        onChange: (event) => setUrl(event.target.value),
        onKeyDown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            convert()
          }
        },
        style: inputStyle,
      }),
      h('button', {
        key: 'convert',
        type: 'button',
        disabled: busy || url.trim() === '',
        onClick: convert,
        style: {
          flex: 'none',
          padding: '4px 12px',
          borderRadius: 8,
          border: 0,
          cursor: busy || url.trim() === '' ? 'default' : 'pointer',
          opacity: busy || url.trim() === '' ? 0.55 : 1,
          background: 'var(--dsw-alias-button-primary-fill)',
          color: 'var(--dsw-alias-label-primary-foreground)',
          fontSize: 12,
          lineHeight: '16px',
        },
      }, busy ? `${t('converting')} ${elapsed}s` : t('convert')),
      h('button', {
        key: 'login',
        type: 'button',
        title: t('loginTitle'),
        'aria-pressed': loginOpen,
        onClick: () => {
          const next = !loginOpen
          setLoginOpen(next)
          if (!next) stopQrTimer()
        },
        style: {
          flex: 'none',
          padding: '3px 8px',
          borderRadius: 8,
          border: `1px solid var(--dsw-alias-border-l2)`,
          background: loginOpen ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
          color: 'inherit',
          cursor: 'pointer',
          fontSize: 12,
        },
      }, `🔑 ${t('login')}`),
      status !== null && status.kind === 'success'
        ? h('button', {
          key: 'open',
          type: 'button',
          onClick: openFolder,
          title: t('openFolder'),
          style: {
            flex: 'none',
            padding: '3px 8px',
            borderRadius: 8,
            border: '1px solid var(--dsw-alias-border-l2)',
            background: 'transparent',
            color: 'inherit',
            cursor: 'pointer',
            fontSize: 12,
          },
        }, t('openFolder'))
        : null,
      ),
      loginOpen
        ? h('div', {
          key: 'login',
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            padding: '6px 8px',
            borderRadius: 10,
            border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-layer-1)',
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('input', {
            type: 'password',
            value: loginValue,
            placeholder: t('loginPlaceholder'),
            disabled: loginBusy,
            spellCheck: false,
            autoComplete: 'off',
            onChange: (event) => setLoginValue(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                saveLogin()
              }
            },
            style: inputStyle,
          }),
          h('button', {
            type: 'button',
            disabled: loginBusy,
            onClick: saveLogin,
            style: {
              flex: 'none',
              padding: '4px 12px',
              borderRadius: 8,
              border: 0,
              cursor: loginBusy ? 'default' : 'pointer',
              opacity: loginBusy ? 0.55 : 1,
              background: 'var(--dsw-alias-button-primary-fill)',
              color: 'var(--dsw-alias-label-primary-foreground)',
              fontSize: 12,
              lineHeight: '16px',
            },
          }, loginBusy ? t('converting') : t('loginSubmit')),
          h('button', {
            type: 'button',
            onClick: closeLogin,
            style: {
              flex: 'none',
              padding: '3px 8px',
              borderRadius: 8,
              border: '1px solid var(--dsw-alias-border-l2)',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              fontSize: 12,
            },
          }, t('loginCancel')),
        ),
        h('div', { style: { ...labelStyle, color: 'var(--dsw-alias-label-secondary)' } }, t('loginEmptyHint')),
        h('div', {
          key: 'qr',
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            paddingTop: 5,
            marginTop: 1,
            borderTop: '1px solid var(--dsw-alias-border-l1)',
          },
        },
        h('button', {
          type: 'button',
          disabled: qrBusy,
          onClick: startQrScan,
          style: {
            ...smallButtonStyle,
            border: 0,
            background: 'var(--dsw-alias-button-primary-fill)',
            color: 'var(--dsw-alias-label-primary-foreground)',
            padding: '4px 12px',
            lineHeight: '16px',
            cursor: qrBusy ? 'default' : 'pointer',
            opacity: qrBusy ? 0.55 : 1,
          },
        }, qrBusy ? t('qrWaiting') : qr ? t('qrNew') : t('qrLogin')),
        qrPhase === 'expired'
          ? h('button', { type: 'button', onClick: startQrScan, style: smallButtonStyle }, t('qrRefresh'))
          : null,
        h('span', {
          style: {
            ...labelStyle,
            color: qrPhase === 'scanned' ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-secondary)',
          },
        }, qrHintText()),
        ),
        qr
          ? h('div', {
            key: 'qr-image',
            style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, padding: '4px 0' },
          },
          h('svg', {
            viewBox: `-4 -4 ${qr.size + 8} ${qr.size + 8}`,
            width: 190,
            height: 190,
            shapeRendering: 'crispEdges',
            style: { background: '#fff', borderRadius: 6 },
          }, h('path', { d: qrPath, fill: '#000' })),
          )
          : null,
        )
        : null,
      status !== null
        ? h('div', {
          role: 'status',
          style: {
            ...labelStyle,
            color: statusColor,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
            maxHeight: status.kind === 'success' ? 150 : 60,
            overflowY: 'auto',
            padding: '0 4px',
          },
        }, status.text)
        : null,
      )
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.commands'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'bili2music: dictionaries')
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'bili2music',
          order: 20,
          locale: NS,
          inject: (sessionId) => ({
            submit: (line) => ctx.remote.commands.execute(sessionId, line, []),
          }),
        }, Panel))
      },
    }
  },
})
