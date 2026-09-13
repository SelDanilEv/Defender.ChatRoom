using System.Net.WebSockets;

namespace Defender.ChatRoom.Services;

public class WebSocketConnectionService
{
    private static readonly TimeSpan DefaultOperationTimeout = TimeSpan.FromSeconds(1);
    private readonly Dictionary<string, WebSocket> _connections = new();
    private readonly Dictionary<string, OperationGate> _operationGates = new();
    private readonly object _lockObj = new();
    private readonly TimeSpan _operationTimeout;

    public WebSocketConnectionService(TimeSpan? operationTimeout = null)
    {
        _operationTimeout = operationTimeout ?? DefaultOperationTimeout;
        if (_operationTimeout <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(operationTimeout));
        }
    }

    public void AddConnection(string connectionId, WebSocket webSocket)
    {
        var operationGate = AcquireOperationGate(connectionId);
        operationGate.Semaphore.Wait();
        try
        {
            operationGate.SendSemaphore.Wait();
            try
            {
                WebSocket? replacedConnection;
                lock (_lockObj)
                {
                    var wasExisting = _connections.TryGetValue(connectionId, out replacedConnection);
                    _connections[connectionId] = webSocket;
                    var totalConnections = _connections.Count;

                    if (wasExisting)
                    {
                        Console.WriteLine($"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] Connection updated in service - ClientId: {connectionId}, TotalConnections: {totalConnections}");
                    }
                    else
                    {
                        Console.WriteLine($"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] Connection added to service - ClientId: {connectionId}, TotalConnections: {totalConnections}");
                    }
                }

                if (replacedConnection != null && !ReferenceEquals(replacedConnection, webSocket))
                {
                    try
                    {
                        replacedConnection.Abort();
                    }
                    catch (Exception ex)
                    {
                        Console.WriteLine($"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] Error aborting replaced connection - ClientId: {connectionId}, Error: {ex.Message}");
                    }
                }
            }
            finally
            {
                operationGate.SendSemaphore.Release();
            }
        }
        finally
        {
            ReleaseOperationGate(connectionId, operationGate);
        }
    }

    public WebSocket? GetConnection(string connectionId)
    {
        lock (_lockObj)
        {
            return _connections.TryGetValue(connectionId, out var ws) ? ws : null;
        }
    }

    public void RemoveConnection(string connectionId)
    {
        var operationGate = AcquireOperationGate(connectionId);
        operationGate.Semaphore.Wait();
        try
        {
            operationGate.SendSemaphore.Wait();
            try
            {
                lock (_lockObj)
                {
                    var removed = _connections.Remove(connectionId);
                    var totalConnections = _connections.Count;

                    if (removed)
                    {
                        Console.WriteLine($"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] Connection removed from service - ClientId: {connectionId}, TotalConnections: {totalConnections}");
                    }
                }
            }
            finally
            {
                operationGate.SendSemaphore.Release();
            }
        }
        finally
        {
            ReleaseOperationGate(connectionId, operationGate);
        }
    }

    public bool RemoveConnection(string connectionId, WebSocket expected)
    {
        return RemoveConnection(connectionId, expected, null);
    }

    public bool RemoveConnection(string connectionId, WebSocket expected, Action? afterRemoval)
    {
        var operationGate = AcquireOperationGate(connectionId);
        operationGate.Semaphore.Wait();
        try
        {
            operationGate.SendSemaphore.Wait();
            try
            {
                lock (_lockObj)
                {
                    if (!_connections.TryGetValue(connectionId, out var current) || !ReferenceEquals(current, expected))
                    {
                        return false;
                    }

                    _connections.Remove(connectionId);
                    Console.WriteLine($"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] Connection removed from service - ClientId: {connectionId}, TotalConnections: {_connections.Count}");
                }

                afterRemoval?.Invoke();
                return true;
            }
            finally
            {
                operationGate.SendSemaphore.Release();
            }
        }
        finally
        {
            ReleaseOperationGate(connectionId, operationGate);
        }
    }

    public bool ExecuteIfCurrent(string connectionId, WebSocket expected, Action action)
    {
        var operationGate = AcquireOperationGate(connectionId);
        operationGate.Semaphore.Wait();
        try
        {
            if (!IsCurrentConnectionUnsafe(connectionId, expected))
            {
                return false;
            }

            action();
            return true;
        }
        finally
        {
            ReleaseOperationGate(connectionId, operationGate);
        }
    }

    public async Task<bool> ExecuteIfCurrentAsync(string connectionId, WebSocket expected, Func<Task> action)
    {
        var operationGate = AcquireOperationGate(connectionId);
        await operationGate.Semaphore.WaitAsync();
        try
        {
            if (!IsCurrentConnectionUnsafe(connectionId, expected))
            {
                return false;
            }

            await action();
            return true;
        }
        finally
        {
            ReleaseOperationGate(connectionId, operationGate);
        }
    }

    public async Task<bool> SendIfCurrentAsync(
        string connectionId,
        WebSocket expected,
        Func<CancellationToken, Task> send,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(send);

        var operationGate = AcquireOperationGate(connectionId);
        var sendGateAcquired = false;
        using var operationCancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        operationCancellation.CancelAfter(_operationTimeout);
        try
        {
            await operationGate.SendSemaphore.WaitAsync(operationCancellation.Token);
            sendGateAcquired = true;
            lock (_lockObj)
            {
                if (!IsCurrentConnectionUnsafe(connectionId, expected))
                {
                    return false;
                }
            }

            await send(operationCancellation.Token);
            return !operationCancellation.IsCancellationRequested;
        }
        finally
        {
            if (sendGateAcquired)
            {
                ReleaseSendGate(connectionId, operationGate);
            }
            else
            {
                ReleaseOperationUser(connectionId, operationGate);
            }
        }
    }

    public bool IsCurrentConnection(string connectionId, WebSocket webSocket)
    {
        lock (_lockObj)
        {
            return IsCurrentConnectionUnsafe(connectionId, webSocket);
        }
    }

    public List<KeyValuePair<string, WebSocket>> GetAllConnectionsExcept(string excludeConnectionId)
    {
        lock (_lockObj)
        {
            return _connections
                .Where(kvp => kvp.Key != excludeConnectionId)
                .ToList();
        }
    }

    public bool HasConnection(string connectionId)
    {
        lock (_lockObj)
        {
            return _connections.ContainsKey(connectionId);
        }
    }

    public List<KeyValuePair<string, WebSocket>> GetAllConnections()
    {
        lock (_lockObj)
        {
            return _connections.ToList();
        }
    }

    private OperationGate AcquireOperationGate(string connectionId)
    {
        lock (_lockObj)
        {
            if (!_operationGates.TryGetValue(connectionId, out var operationGate))
            {
                operationGate = new OperationGate();
                _operationGates[connectionId] = operationGate;
            }

            operationGate.ActiveUsers++;
            return operationGate;
        }
    }

    private void ReleaseOperationGate(string connectionId, OperationGate operationGate)
    {
        operationGate.Semaphore.Release();

        ReleaseOperationUser(connectionId, operationGate);
    }

    private void ReleaseSendGate(string connectionId, OperationGate operationGate)
    {
        operationGate.SendSemaphore.Release();

        ReleaseOperationUser(connectionId, operationGate);
    }

    private void ReleaseOperationUser(string connectionId, OperationGate operationGate)
    {
        lock (_lockObj)
        {
            if (!_operationGates.TryGetValue(connectionId, out var currentGate)
                || !ReferenceEquals(currentGate, operationGate))
            {
                return;
            }

            operationGate.ActiveUsers--;
            if (operationGate.ActiveUsers == 0 && !_connections.ContainsKey(connectionId))
            {
                _operationGates.Remove(connectionId);
                operationGate.Dispose();
            }
        }
    }

    private bool IsCurrentConnectionUnsafe(string connectionId, WebSocket webSocket)
    {
        return _connections.TryGetValue(connectionId, out var current) && ReferenceEquals(current, webSocket);
    }

    private sealed class OperationGate : IDisposable
    {
        public SemaphoreSlim Semaphore { get; } = new(1, 1);
        public SemaphoreSlim SendSemaphore { get; } = new(1, 1);
        public int ActiveUsers { get; set; }

        public void Dispose()
        {
            Semaphore.Dispose();
            SendSemaphore.Dispose();
        }
    }
}
