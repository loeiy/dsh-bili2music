/**
 * Browser half of dsh-bili2music: a compact dock panel below the composer that
 * submits `/bili <url>` through the same Host command the chat composer uses.
 */
window.__ModuleLoader__.load({
  id: 'dsh-bili2music',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef } = React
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

    function Panel(props) {
      const { t, submit } = props
      const [url, setUrl] = useState('')
      const [busy, setBusy] = useState(false)
      const [status, setStatus] = useState(null)
      const [elapsed, setElapsed] = useState(0)
      const [loginOpen, setLoginOpen] = useState(false)
      const [loginValue, setLoginValue] = useState('')
      const [loginBusy, setLoginBusy] = useState(false)
      const timerRef = useRef(null)

      useEffect(() => () => {
        if (timerRef.current) clearInterval(timerRef.current)
      }, [])

      const stopTimer = () => {
        if (timerRef.current) {
          clearInterval(timerRef.current)
          timerRef.current = null
        }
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
        onClick: () => setLoginOpen((open) => !open),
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
            onClick: () => setLoginOpen(false),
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
