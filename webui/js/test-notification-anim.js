document.addEventListener('DOMContentLoaded', function () {
    const appleContainer = document.getElementById('animation-container');
    const otherContainer = document.getElementById('animation-container-other');
    if (!appleContainer || !otherContainer) return;

    const userAgent = navigator.userAgent.toLowerCase();
    const isAppleDevice =
        userAgent.includes('iphone') ||
        userAgent.includes('ipad') ||
        userAgent.includes('ipod') ||
        userAgent.includes('macintosh');

    if (isAppleDevice) {
        appleContainer.classList.remove('hidden');
        otherContainer.classList.add('hidden');
    } else {
        appleContainer.classList.add('hidden');
        otherContainer.classList.remove('hidden');
    }
});
