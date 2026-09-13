using System.Net.WebSockets;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;

namespace Defender.ChatRoom.Services;

public class WebSocketMessageService
{
    private static readonly TimeSpan DefaultOperationTimeout = TimeSpan.FromSeconds(1);
    private readonly ConditionalWeakTable<WebSocket, SemaphoreSlim> _sendLocks = new();
    private readonly TimeSpan _operationTimeout;

    public WebSocketMessageService(TimeSpan? operationTimeout = null)
    {
        _operationTimeout = operationTimeout ?? DefaultOperationTimeout;
        if (_operationTimeout <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(operationTimeout));
        }
    }

    public Task SendMessageAsync(
        WebSocket ws,
        object message,
        CancellationToken cancellationToken = default)
    {
        var json = JsonSerializer.Serialize(message);
        return SendRawAsync(ws, json, cancellationToken);
    }

    public async Task SendRawAsync(
        WebSocket ws,
        string text,
        CancellationToken cancellationToken = default)
    {
        CancellationTokenSource? operationCancellation = null;
        var operationToken = cancellationToken;
        if (!operationToken.CanBeCanceled)
        {
            operationCancellation = CreateBoundedCancellationTokenSource();
            operationToken = operationCancellation.Token;
        }

        var sendLock = _sendLocks.GetValue(ws, static _ => new SemaphoreSlim(1, 1));
        var sendLockAcquired = false;
        try
        {
            try
            {
                await sendLock.WaitAsync(operationToken);
                sendLockAcquired = true;
                if (ws.State != WebSocketState.Open)
                {
                    return;
                }

                var bytes = Encoding.UTF8.GetBytes(text);
                await ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, operationToken);
            }
            catch (WebSocketException ex)
            {
                Console.WriteLine($"WebSocket send failed on a closing socket: {ex.Message}");
            }
            catch (ObjectDisposedException ex)
            {
                Console.WriteLine($"WebSocket send failed on a disposed socket: {ex.Message}");
            }
            catch (OperationCanceledException)
            {
                Console.WriteLine("WebSocket send was cancelled.");
            }
            finally
            {
                if (sendLockAcquired)
                {
                    sendLock.Release();
                }
            }
        }
        finally
        {
            operationCancellation?.Dispose();
        }
    }

    public CancellationTokenSource CreateBoundedCancellationTokenSource(CancellationToken parentToken = default)
    {
        var cancellationSource = CancellationTokenSource.CreateLinkedTokenSource(parentToken);
        cancellationSource.CancelAfter(_operationTimeout);
        return cancellationSource;
    }
}
